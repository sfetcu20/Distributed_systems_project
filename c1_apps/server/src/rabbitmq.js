'use strict';

const amqp = require('amqplib');

const AMQP_URL      = 'amqp://guest:guest@rabbitmq:5672';
const EXCHANGE      = 'bmp_exchange';
const MAX_RETRIES   = 15;
const RETRY_DELAY_MS = 3000;

let connection   = null;
let pubChannel   = null;   // used by C1 to publish encryption jobs
let subChannel   = null;   // used by C1 to consume job-done notifications
let reconnecting = false;
let doneHandler  = null;   // callback(jobId, downloadUrl) wired up in index.js

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function setupDoneConsumer() {
  if (!subChannel || !doneHandler) return;
  const q = await subChannel.assertQueue('bmp_done', {
    durable: false, exclusive: false, autoDelete: true,
  });
  await subChannel.bindQueue(q.queue, EXCHANGE, 'bmp.done');
  await subChannel.consume(q.queue, (msg) => {
    if (!msg) return;
    try {
      const { jobId, downloadUrl } = JSON.parse(msg.content.toString());
      doneHandler(jobId, downloadUrl);
    } catch (e) {
      console.error('[RabbitMQ] bmp.done parse error:', e.message);
    }
    subChannel.ack(msg);
  });
  console.log('[RabbitMQ] Subscribed to bmp.done → queue bmp_done');
}

async function setupConnection() {
  connection  = await amqp.connect(AMQP_URL);
  pubChannel  = await connection.createChannel();
  subChannel  = await connection.createChannel();

  await pubChannel.assertExchange(EXCHANGE, 'topic', { durable: true });
  await setupDoneConsumer();

  connection.on('error', (err) =>
    console.error('[RabbitMQ] Connection error:', err.message));

  connection.on('close', () => {
    if (!reconnecting) {
      console.warn('[RabbitMQ] Connection closed — scheduling reconnect...');
      scheduleReconnect();
    }
  });

  console.log('[RabbitMQ] Connected to broker, exchange declared');
}

function scheduleReconnect() {
  reconnecting = true;
  connection = pubChannel = subChannel = null;
  setTimeout(async () => {
    try {
      await setupConnection();
      reconnecting = false;
      console.log('[RabbitMQ] Reconnected successfully');
    } catch (err) {
      console.error('[RabbitMQ] Reconnect failed:', err.message);
      scheduleReconnect();
    }
  }, RETRY_DELAY_MS);
}

async function connectBroker() {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await setupConnection();
      return;
    } catch (err) {
      console.error(`[RabbitMQ] Attempt ${attempt}/${MAX_RETRIES} failed: ${err.message}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY_MS);
    }
  }
  console.error('[RabbitMQ] All connection attempts exhausted. Exiting.');
  process.exit(1);
}

function publishBmp({ buffer, headers, routingKey, messageId }) {
  if (!pubChannel) throw new Error('RabbitMQ channel not available');
  pubChannel.publish(EXCHANGE, routingKey, buffer, {
    contentType: 'image/bmp',
    messageId,
    timestamp: Date.now(),
    persistent: true,
    headers,
  });
  console.log(`[RabbitMQ] Published jobId=${messageId} routingKey=${routingKey} bytes=${buffer.length}`);
}

/* Register the callback that fires when C3 publishes bmp.done */
function onJobDone(callback) {
  doneHandler = callback;
  if (subChannel) setupDoneConsumer();  // connect immediately if already up
}

async function closeBroker() {
  reconnecting = true;
  try {
    if (pubChannel)  await pubChannel.close();
    if (subChannel)  await subChannel.close();
    if (connection)  await connection.close();
    console.log('[RabbitMQ] Connection closed gracefully');
  } catch (err) {
    console.error('[RabbitMQ] Error during close:', err.message);
  }
}

module.exports = { connectBroker, publishBmp, closeBroker, onJobDone };
