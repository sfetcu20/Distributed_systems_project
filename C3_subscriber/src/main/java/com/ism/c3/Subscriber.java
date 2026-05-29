package com.ism.c3;

import com.rabbitmq.client.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public class Subscriber {

    private static final Logger log = LoggerFactory.getLogger(Subscriber.class);

    private static final String EXCHANGE    = "bmp_exchange";
    private static final String QUEUE       = "bmp_jobs";
    private static final String BINDING_KEY = "bmp.#";
    private static final int    MAX_RETRIES = 15;
    private static final long   RETRY_DELAY = 3_000L;

    private static final String WORK_DIR       = "/mnt/bmp_data";
    private static final String BMP_CRYPTO     = "/app/bmp_crypto";
    private static final long   MPI_TIMEOUT_MS = 300_000L;  // 5 minutes

    /* Internal Docker-network URLs (container-to-container) */
    private static final String C5_INTERNAL_URL =
            System.getenv().getOrDefault("C5_INTERNAL_URL", "http://c5:5000");
    /* URL the browser will use to reach C5 (host-mapped port) */
    private static final String C5_PUBLIC_URL   =
            System.getenv().getOrDefault("C5_PUBLIC_URL", "http://localhost:5000");
    private static final String C1_URL          =
            System.getenv().getOrDefault("C1_URL", "http://c1:3000");

    private static final HttpClient HTTP = HttpClient.newHttpClient();

    public static void main(String[] args) throws InterruptedException {
        new File(WORK_DIR).mkdirs();

        Connection connection = connect();

        Channel channel;
        try {
            channel = connection.createChannel();
            channel.exchangeDeclare(EXCHANGE, "topic", true);
            channel.queueDeclare(QUEUE, true, false, false, null);
            channel.queueBind(QUEUE, EXCHANGE, BINDING_KEY);
            channel.basicQos(1);
        } catch (IOException e) {
            log.error("[C3] Failed to set up topology: {}", e.getMessage(), e);
            System.exit(1);
            return;
        }

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            log.info("[C3] Shutting down...");
            try {
                if (channel.isOpen())    channel.close();
                if (connection.isOpen()) connection.close();
                log.info("[C3] Connection closed gracefully");
            } catch (IOException | TimeoutException e) {
                log.warn("[C3] Error during shutdown: {}", e.getMessage());
            }
        }));

        DeliverCallback onDeliver = (consumerTag, delivery) -> {
            AMQP.BasicProperties props = delivery.getProperties();
            String messageId  = props.getMessageId();
            long   tag        = delivery.getEnvelope().getDeliveryTag();
            byte[] body       = delivery.getBody();
            Map<String, Object> headers = props.getHeaders();

            try {
                if (headers == null) {
                    log.error("[C3] Message {} has no headers — nacking", messageId);
                    channel.basicNack(tag, false, false);
                    return;
                }

                String  operation  = headerStr(headers, "operation");
                String  mode       = headerStr(headers, "mode");
                String  key        = headerStr(headers, "key");
                String  salt       = headerStr(headers, "salt");
                Integer iterations = headerInt(headers, "iterations");
                Integer keyLength  = headerInt(headers, "keyLength");
                String  iv         = headerStr(headers, "iv");

                if (operation == null || mode == null || key == null
                        || salt == null || iterations == null || keyLength == null) {
                    log.error("[C3] Message {} missing required headers — nacking", messageId);
                    channel.basicNack(tag, false, false);
                    return;
                }

                boolean needsIv = !"ECB".equalsIgnoreCase(mode);
                if (needsIv && iv == null) {
                    log.error("[C3] Message {} mode={} requires IV — nacking", messageId, mode);
                    channel.basicNack(tag, false, false);
                    return;
                }

                log.info("[C3] Job {} | op={} mode={} size={}B key={}",
                        messageId, operation, mode, body.length, truncHex(key));

                /* 1. Persist incoming BMP to shared volume */
                String inputPath  = WORK_DIR + "/" + messageId + ".bmp";
                String resultPath = WORK_DIR + "/" + messageId + "_result.bmp";
                Files.write(Paths.get(inputPath), body);
                log.info("[C3] BMP saved → {}", inputPath);

                /* 2. Distribute + process via OpenMPI (C3 rank-0, C4 rank-1) */
                boolean mpiOk = launchMpiJob(messageId, operation, mode.toUpperCase(), key, iv);
                File resultFile = new File(resultPath);

                if (!mpiOk || !resultFile.exists()) {
                    log.error("[C3] Job {} — MPI failed or no result file", messageId);
                    channel.basicNack(tag, false, false);
                    new File(inputPath).delete();
                    return;
                }
                log.info("[C3] Job {} — MPI done ({} bytes)", messageId, resultFile.length());

                /* 3. Upload processed BMP to C5 MySQL BLOB store */
                byte[] resultBytes = Files.readAllBytes(Paths.get(resultPath));
                boolean stored = uploadToC5(messageId, operation, mode, resultBytes);

                if (!stored) {
                    log.error("[C3] Job {} — C5 upload failed", messageId);
                    channel.basicNack(tag, false, false);
                    new File(inputPath).delete();
                    return;
                }

                /* 4. Notify C1 so it can push download URL to the browser via WebSocket */
                String downloadUrl = C5_PUBLIC_URL + "/api/images/" + messageId;
                notifyC1(messageId, downloadUrl);

                channel.basicAck(tag, false);
                log.info("[C3] Job {} complete. Download: {}", messageId, downloadUrl);

                /* Clean up working files; result persists in MySQL */
                new File(inputPath).delete();
                new File(resultPath).delete();

            } catch (Exception e) {
                log.error("[C3] Unexpected error on message {}: {}", messageId, e.getMessage(), e);
                try { channel.basicNack(tag, false, false); }
                catch (IOException ex) { log.error("[C3] Failed to nack {}: {}", messageId, ex.getMessage()); }
            }
        };

        try {
            channel.basicConsume(QUEUE, false, onDeliver,
                    consumerTag -> log.warn("[C3] Consumer cancelled: {}", consumerTag));
        } catch (IOException e) {
            log.error("[C3] Failed to start consumer: {}", e.getMessage(), e);
            System.exit(1);
        }

        log.info("[C3] Ready — queue='{}' exchange='{}' binding='{}'",
                QUEUE, EXCHANGE, BINDING_KEY);
        Thread.currentThread().join();
    }

    /* ── MPI launcher ─────────────────────────────────────────────────────── */

    private static boolean launchMpiJob(String jobId, String operation,
                                         String mode, String keyHex, String ivHex) {
        // Attempt 1: distributed — C3 (rank 0) + C4 (rank 1) via SSH
        log.info("[C3] Attempting distributed MPI on C3+C4...");
        if (runMpi(jobId, operation, mode, keyHex, ivHex, "c3:1,c4:1")) {
            return true;
        }
        // Attempt 2: both ranks local on C3 (shared memory, no SSH needed)
        log.warn("[C3] Distributed MPI failed — falling back to 2 local ranks on C3");
        return runMpi(jobId, operation, mode, keyHex, ivHex, null);
    }

    private static boolean runMpi(String jobId, String operation, String mode,
                                   String keyHex, String ivHex, String hostSpec) {
        List<String> cmd = new ArrayList<>();
        cmd.add("mpirun");
        cmd.add("--allow-run-as-root");
        cmd.add("--mca"); cmd.add("btl"); cmd.add("tcp,self");
        if (hostSpec != null) {
            cmd.add("--mca"); cmd.add("plm_rsh_no_tree_spawn"); cmd.add("1");
            cmd.add("--host"); cmd.add(hostSpec);
        }
        cmd.add("-np"); cmd.add("2");
        cmd.add(BMP_CRYPTO);
        cmd.add(jobId); cmd.add(operation); cmd.add(mode); cmd.add(keyHex);
        if (ivHex != null) cmd.add(ivHex);

        log.info("[C3] mpirun: {}", String.join(" ", cmd));
        try {
            ProcessBuilder pb = new ProcessBuilder(cmd);
            pb.directory(new File(WORK_DIR));
            pb.redirectErrorStream(true);
            Process proc = pb.start();

            try (BufferedReader reader =
                         new BufferedReader(new InputStreamReader(proc.getInputStream()))) {
                String line;
                while ((line = reader.readLine()) != null) log.info("[MPI] {}", line);
            }

            boolean finished = proc.waitFor(MPI_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            if (!finished) {
                proc.destroyForcibly();
                log.error("[C3] MPI timed out after {}ms", MPI_TIMEOUT_MS);
                return false;
            }
            int code = proc.exitValue();
            if (code != 0) { log.error("[C3] MPI exited code {}", code); return false; }
            return true;

        } catch (IOException | InterruptedException e) {
            log.error("[C3] Failed to launch MPI: {}", e.getMessage(), e);
            Thread.currentThread().interrupt();
            return false;
        }
    }

    /* ── C5 upload ────────────────────────────────────────────────────────── */

    private static boolean uploadToC5(String jobId, String operation,
                                       String mode, byte[] data) {
        try {
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(C5_INTERNAL_URL + "/api/images"))
                    .header("Content-Type", "application/octet-stream")
                    .header("X-Job-Id",     jobId)
                    .header("X-Operation",  operation)
                    .header("X-Mode",       mode)
                    .POST(HttpRequest.BodyPublishers.ofByteArray(data))
                    .build();

            HttpResponse<String> resp = HTTP.send(req, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() == 200) {
                log.info("[C3] Uploaded {}B to C5 for job {}", data.length, jobId);
                return true;
            }
            log.error("[C3] C5 upload returned HTTP {}: {}", resp.statusCode(), resp.body());
            return false;
        } catch (Exception e) {
            log.error("[C3] C5 upload error: {}", e.getMessage(), e);
            return false;
        }
    }

    /* ── C1 notification ──────────────────────────────────────────────────── */

    private static void notifyC1(String jobId, String downloadUrl) {
        try {
            String json = "{\"downloadUrl\":\"" + downloadUrl + "\"}";
            HttpRequest req = HttpRequest.newBuilder()
                    .uri(URI.create(C1_URL + "/api/jobs/" + jobId + "/ready"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json))
                    .build();
            HttpResponse<String> resp = HTTP.send(req, HttpResponse.BodyHandlers.ofString());
            log.info("[C3] C1 notified for job {}: HTTP {} body={}", jobId, resp.statusCode(), resp.body());
        } catch (Exception e) {
            log.warn("[C3] C1 notification failed for job {}: {}", jobId, e.getMessage());
        }
    }

    /* ── RabbitMQ connection ──────────────────────────────────────────────── */

    private static Connection connect() throws InterruptedException {
        ConnectionFactory factory = new ConnectionFactory();
        factory.setHost("rabbitmq");
        factory.setPort(5672);
        factory.setUsername("guest");
        factory.setPassword("guest");
        factory.setAutomaticRecoveryEnabled(true);
        factory.setNetworkRecoveryInterval(5_000);

        for (int attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                Connection conn = factory.newConnection();
                log.info("[C3] Connected to RabbitMQ (attempt {}/{})", attempt, MAX_RETRIES);
                return conn;
            } catch (IOException | TimeoutException e) {
                log.warn("[C3] Connection attempt {}/{} failed: {}", attempt, MAX_RETRIES, e.getMessage());
                if (attempt < MAX_RETRIES) Thread.sleep(RETRY_DELAY);
            }
        }
        log.error("[C3] All {} connection attempts exhausted — exiting", MAX_RETRIES);
        System.exit(1);
        return null;
    }

    /* ── Helpers ──────────────────────────────────────────────────────────── */

    private static String headerStr(Map<String, Object> headers, String name) {
        Object val = headers.get(name);
        return val != null ? val.toString() : null;
    }

    private static Integer headerInt(Map<String, Object> headers, String name) {
        Object val = headers.get(name);
        if (val == null) return null;
        if (val instanceof Number) return ((Number) val).intValue();
        try { return Integer.parseInt(val.toString()); }
        catch (NumberFormatException e) { return null; }
    }

    private static String truncHex(String hex) {
        if (hex == null || hex.length() <= 8) return hex;
        return hex.substring(0, 8) + "...(" + hex.length() + " chars)";
    }
}
