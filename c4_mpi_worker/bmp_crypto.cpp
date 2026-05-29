/**
 * bmp_crypto — parallel AES-256 BMP image encryption/decryption
 *
 * Uses OpenMPI to distribute pixel data across C3 (rank 0) and C4 (rank 1+),
 * and OpenMP to parallelize block processing within each rank.
 *
 * Usage:
 *   mpirun -np 2 --host c3:1,c4:1 bmp_crypto <jobId> <encrypt|decrypt> <ECB|CBC> <keyHex> [<ivHex>]
 *
 * Files (on shared volume /mnt/bmp_data):
 *   Input:  <jobId>.bmp
 *   Output: <jobId>_result.bmp
 */

#include <mpi.h>
#include <omp.h>
#include <openssl/evp.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <vector>
#include <string>
#include <fstream>
#include <iterator>

static std::vector<uint8_t> fromHex(const std::string& hex) {
    std::vector<uint8_t> out;
    out.reserve(hex.size() / 2);
    for (size_t i = 0; i + 1 < hex.size(); i += 2) {
        char buf[3] = { hex[i], hex[i + 1], '\0' };
        out.push_back(static_cast<uint8_t>(strtol(buf, nullptr, 16)));
    }
    return out;
}

/* AES-256 single-block ECB operation — each call uses its own EVP_CIPHER_CTX,
   making it safe to call from parallel OpenMP threads. */
static void aesBlock(const uint8_t* in, uint8_t* out, const uint8_t* key, bool enc) {
    EVP_CIPHER_CTX* ctx = EVP_CIPHER_CTX_new();
    int len = 0;
    if (enc) {
        EVP_EncryptInit_ex(ctx, EVP_aes_256_ecb(), nullptr, key, nullptr);
        EVP_CIPHER_CTX_set_padding(ctx, 0);
        EVP_EncryptUpdate(ctx, out, &len, in, 16);
    } else {
        EVP_DecryptInit_ex(ctx, EVP_aes_256_ecb(), nullptr, key, nullptr);
        EVP_CIPHER_CTX_set_padding(ctx, 0);
        EVP_DecryptUpdate(ctx, out, &len, in, 16);
    }
    EVP_CIPHER_CTX_free(ctx);
}

/* ECB: embarrassingly parallel — every block is independent. */
static std::vector<uint8_t> processECB(
    const uint8_t* data, size_t size,
    const std::vector<uint8_t>& key, bool enc)
{
    size_t nblocks = size / 16;
    std::vector<uint8_t> out(nblocks * 16);

    #pragma omp parallel for schedule(dynamic, 64)
    for (int i = 0; i < static_cast<int>(nblocks); i++) {
        aesBlock(data + i * 16, out.data() + i * 16, key.data(), enc);
    }
    return out;
}

/*
 * CBC decrypt: P[i] = D(C[i]) XOR C[i-1]
 *   - AES block decryptions are independent → parallel with OpenMP
 *   - XOR pass is also independent → parallel with OpenMP
 *
 * CBC encrypt: C[i] = E(P[i] XOR C[i-1])
 *   - Sequential dependency within a rank; different ranks run concurrently.
 *   - For correct inter-rank chaining, rank r>0 receives the last ciphertext
 *     block of rank r-1 as its IV via MPI (see main()).
 */
static std::vector<uint8_t> processCBC(
    const uint8_t* data, size_t size,
    const std::vector<uint8_t>& key,
    const uint8_t* iv, bool enc)
{
    size_t nblocks = size / 16;
    std::vector<uint8_t> out(nblocks * 16);

    if (!enc) {
        std::vector<uint8_t> raw(nblocks * 16);

        #pragma omp parallel for schedule(dynamic, 64)
        for (int i = 0; i < static_cast<int>(nblocks); i++) {
            aesBlock(data + i * 16, raw.data() + i * 16, key.data(), false);
        }

        #pragma omp parallel for schedule(static)
        for (int i = 0; i < static_cast<int>(nblocks); i++) {
            const uint8_t* prev = (i == 0) ? iv : data + (i - 1) * 16;
            for (int j = 0; j < 16; j++) {
                out[i * 16 + j] = raw[i * 16 + j] ^ prev[j];
            }
        }
    } else {
        /* Sequential within the rank — parallelism is across MPI ranks. */
        const uint8_t* prev = iv;
        uint8_t xored[16];
        for (size_t i = 0; i < nblocks; i++) {
            for (int j = 0; j < 16; j++) xored[j] = data[i * 16 + j] ^ prev[j];
            aesBlock(xored, out.data() + i * 16, key.data(), true);
            prev = out.data() + i * 16;
        }
    }
    return out;
}

int main(int argc, char* argv[]) {
    MPI_Init(&argc, &argv);
    int rank, nprocs;
    MPI_Comm_rank(MPI_COMM_WORLD, &rank);
    MPI_Comm_size(MPI_COMM_WORLD, &nprocs);

    if (argc < 5) {
        if (rank == 0)
            fprintf(stderr, "Usage: %s <jobId> <encrypt|decrypt> <ECB|CBC> <keyHex> [<ivHex>]\n", argv[0]);
        MPI_Finalize();
        return 1;
    }

    const std::string jobId     = argv[1];
    const std::string operation = argv[2];
    const std::string mode      = argv[3];
    const std::string keyHex    = argv[4];
    const std::string ivHex     = (argc > 5) ? argv[5] : "";

    const bool isEncrypt = (operation == "encrypt");
    const bool isCBC     = (mode == "CBC");

    const std::vector<uint8_t> key = fromHex(keyHex);
    std::vector<uint8_t> iv;
    if (isCBC) iv = fromHex(ivHex);

    const std::string workDir    = "/mnt/bmp_data";
    const std::string inputPath  = workDir + "/" + jobId + ".bmp";
    const std::string outputPath = workDir + "/" + jobId + "_result.bmp";

    /* ------------------------------------------------------------------ */
    /* Rank 0: read file, broadcast to all ranks                           */
    /* ------------------------------------------------------------------ */
    std::vector<uint8_t> fileData;
    uint32_t pixelOffset = 0;
    uint64_t fileSize    = 0;

    if (rank == 0) {
        std::ifstream in(inputPath, std::ios::binary);
        if (!in) {
            fprintf(stderr, "[rank0] Cannot open input: %s\n", inputPath.c_str());
            MPI_Abort(MPI_COMM_WORLD, 1);
        }
        fileData.assign(std::istreambuf_iterator<char>(in), {});
        in.close();

        if (fileData.size() < 54 || fileData[0] != 'B' || fileData[1] != 'M') {
            fprintf(stderr, "[rank0] Not a valid BMP file\n");
            MPI_Abort(MPI_COMM_WORLD, 1);
        }

        fileSize    = fileData.size();
        pixelOffset = *reinterpret_cast<uint32_t*>(fileData.data() + 10);

        printf("[rank0] BMP loaded: %llu bytes | pixelOffset=%u | op=%s mode=%s | ranks=%d threads=%d\n",
               (unsigned long long)fileSize, pixelOffset,
               operation.c_str(), mode.c_str(),
               nprocs, omp_get_max_threads());
        fflush(stdout);
    }

    MPI_Bcast(&fileSize,    1, MPI_UNSIGNED_LONG_LONG, 0, MPI_COMM_WORLD);
    MPI_Bcast(&pixelOffset, 1, MPI_UNSIGNED,           0, MPI_COMM_WORLD);

    if (rank != 0) fileData.resize(static_cast<size_t>(fileSize));
    MPI_Bcast(fileData.data(), static_cast<int>(fileSize), MPI_BYTE, 0, MPI_COMM_WORLD);

    /* ------------------------------------------------------------------ */
    /* Divide pixel data into per-rank chunks (each multiple of 16 bytes) */
    /* ------------------------------------------------------------------ */
    const uint8_t* pixStart = fileData.data() + pixelOffset;
    size_t         pixTotal = static_cast<size_t>(fileSize) - pixelOffset;
    size_t         aligned  = (pixTotal / 16) * 16;   /* AES-block-aligned portion */

    size_t chunkBase = (aligned / static_cast<size_t>(nprocs) / 16) * 16;
    size_t myStart   = static_cast<size_t>(rank) * chunkBase;
    size_t myLen;
    if (rank < nprocs - 1)
        myLen = chunkBase;
    else
        myLen = aligned - myStart;   /* last rank absorbs remainder */

    printf("[rank%d] chunk: offset=%zu len=%zu of %zu pixel bytes\n",
           rank, myStart, myLen, aligned);
    fflush(stdout);

    /* ------------------------------------------------------------------ */
    /* Determine per-rank IV for CBC                                        */
    /* For decrypt: IV = last ciphertext block preceding this chunk        */
    /* For encrypt: chain last ciphertext of previous rank via MPI_Send/   */
    /*              MPI_Recv so the full CBC chain is contiguous            */
    /* ------------------------------------------------------------------ */
    std::vector<uint8_t> rankIv(16, 0);
    if (isCBC) {
        if (!isEncrypt) {
            if (rank == 0) {
                rankIv = iv;
            } else {
                /* Preceding ciphertext block is in the original (encrypted) file */
                const uint8_t* prev = pixStart + myStart - 16;
                rankIv.assign(prev, prev + 16);
            }
        } else {
            /* Encrypt: rank 0 starts with the given IV.
               Rank r>0 receives the last ciphertext block from rank r-1. */
            rankIv = iv;  /* default; rank 0 uses this directly */
        }
    }

    /* ------------------------------------------------------------------ */
    /* Process chunk                                                        */
    /* ------------------------------------------------------------------ */
    std::vector<uint8_t> myResult;
    if (myLen > 0) {
        if (!isCBC) {
            myResult = processECB(pixStart + myStart, myLen, key, isEncrypt);
        } else {
            myResult = processCBC(pixStart + myStart, myLen, key, rankIv.data(), isEncrypt);

            /* For CBC encrypt: send our last ciphertext block to rank+1 */
            if (isEncrypt) {
                if (rank < nprocs - 1) {
                    MPI_Send(myResult.data() + myResult.size() - 16, 16, MPI_BYTE,
                             rank + 1, 0, MPI_COMM_WORLD);
                }
                if (rank > 0) {
                    /* We already processed with rankIv=iv above (pass 1).
                       Now receive the correct IV from rank-1 and re-process. */
                    std::vector<uint8_t> correctIv(16);
                    MPI_Recv(correctIv.data(), 16, MPI_BYTE,
                             rank - 1, 0, MPI_COMM_WORLD, MPI_STATUS_IGNORE);
                    myResult = processCBC(pixStart + myStart, myLen, key, correctIv.data(), true);
                    /* Forward updated last block to next rank */
                    if (rank < nprocs - 1) {
                        MPI_Send(myResult.data() + myResult.size() - 16, 16, MPI_BYTE,
                                 rank + 1, 1, MPI_COMM_WORLD);
                    }
                }
            }
        }
    }

    /* ------------------------------------------------------------------ */
    /* Gather results on rank 0                                             */
    /* ------------------------------------------------------------------ */
    int mySize = static_cast<int>(myResult.size());
    std::vector<int> recvCounts(nprocs), displs(nprocs);
    MPI_Gather(&mySize, 1, MPI_INT, recvCounts.data(), 1, MPI_INT, 0, MPI_COMM_WORLD);

    std::vector<uint8_t> gathered;
    if (rank == 0) {
        int total = 0;
        for (int i = 0; i < nprocs; i++) { displs[i] = total; total += recvCounts[i]; }
        gathered.resize(static_cast<size_t>(total));
    }

    MPI_Gatherv(myResult.data(), mySize, MPI_BYTE,
                gathered.data(), recvCounts.data(), displs.data(), MPI_BYTE,
                0, MPI_COMM_WORLD);

    /* ------------------------------------------------------------------ */
    /* Rank 0: reconstruct file and write output                           */
    /* ------------------------------------------------------------------ */
    if (rank == 0) {
        std::vector<uint8_t> output;
        output.reserve(static_cast<size_t>(fileSize));
        output.insert(output.end(), fileData.begin(), fileData.begin() + pixelOffset);
        output.insert(output.end(), gathered.begin(), gathered.end());
        /* Unaligned trailing bytes (0–15) are copied unchanged */
        if (pixelOffset + aligned < static_cast<size_t>(fileSize)) {
            output.insert(output.end(),
                          fileData.begin() + pixelOffset + aligned,
                          fileData.end());
        }

        std::ofstream out(outputPath, std::ios::binary);
        if (!out) {
            fprintf(stderr, "[rank0] Cannot write output: %s\n", outputPath.c_str());
            MPI_Abort(MPI_COMM_WORLD, 1);
        }
        out.write(reinterpret_cast<const char*>(output.data()),
                  static_cast<std::streamsize>(output.size()));
        out.close();

        printf("[rank0] Done. Output: %s (%zu bytes)\n",
               outputPath.c_str(), output.size());
        fflush(stdout);
    }

    MPI_Barrier(MPI_COMM_WORLD);
    MPI_Finalize();
    return 0;
}
