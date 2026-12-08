const { v1: uuidv1 } = require('uuid');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const fs = require('fs');
const path = require('path');

const sqsClient = new SQSClient({ region: process.env.REGION });
const sesClient = new SESClient({ region: process.env.REGION });
const QUEUE_URL = process.env.PENDING_MESSAGES_QUEUE;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_LENGTHS = { name: 200, lastname: 200, email: 200, phone: 50, message: 5000 };

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return 'Payload inválido';
  const { name, lastname, email, message } = payload;
  if (!name || !lastname || !email || !message) {
    return 'Faltan campos requeridos (name, lastname, email, message)';
  }
  if (typeof email !== 'string' || !EMAIL_RE.test(email)) return 'Email inválido';
  for (const [field, max] of Object.entries(MAX_LENGTHS)) {
    const value = payload[field];
    if (value != null && String(value).length > max) {
      return `El campo "${field}" excede el largo máximo de ${max} caracteres`;
    }
  }
  return null;
}

exports.reciveMessage = async (event) => {
  let payload;
  try {
    payload = JSON.parse(event?.body ?? '');
  } catch {
    return sendResponse(400, 'JSON inválido');
  }

  const validationError = validatePayload(payload);
  if (validationError) return sendResponse(400, validationError);

  const id = uuidv1();
  const { name, lastname, phone, message, email } = payload;

  const messageToSend = {
    id,
    name,
    email,
    lastname,
    phone: phone ?? '',
    message,
    timestamp: Date.now(),
  };

  console.log('Mensaje:', JSON.stringify(messageToSend));

  try {
    const data = await sqsClient.send(
      new SendMessageCommand({
        MessageBody: JSON.stringify(messageToSend),
        QueueUrl: QUEUE_URL,
      }),
    );

    return sendResponse(200, { id, messageId: data.MessageId });
  } catch (err) {
    console.error('Error al encolar el mensaje:', err);
    return sendResponse(500, 'Error al procesar el mensaje');
  }
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

exports.sendEmail = async (event) => {
  console.log('Lambda sendEmail activada');

  const record = event.Records[0];
  const message = JSON.parse(record.body);

  let htmlTemplate;
  try {
    htmlTemplate = fs.readFileSync(path.join(__dirname, 'emailTemplate.html'), 'utf8');
  } catch (err) {
    console.error('Error al leer el template HTML:', err);
    return sendResponse(500, 'Error al leer el template HTML');
  }

  // Todos los campos vienen de un formulario público: se escapan antes de
  // insertarlos en el HTML del mail para evitar inyección de markup/links.
  htmlTemplate = htmlTemplate
    .replace('{{name}}', escapeHtml(message.name))
    .replace('{{lastname}}', escapeHtml(message.lastname))
    .replace('{{message}}', escapeHtml(message.message))
    .replace('{{email}}', escapeHtml(message.email))
    .replace('{{phone}}', escapeHtml(message.phone));

  try {
    const data = await sesClient.send(
      new SendEmailCommand({
        Destination: { ToAddresses: [process.env.DESTINATION_EMAIL] },
        Message: {
          Body: { Html: { Data: htmlTemplate } },
          Subject: { Data: `Nuevo correo de ${message.name} ${message.lastname}` },
        },
        Source: process.env.EMAIL_SOURCE,
      }),
    );
    console.log('Correo enviado:', data.MessageId);
  } catch (err) {
    console.error('Error al enviar el correo:', err);
    // Relanzamos para que SQS no borre el mensaje y lo reintente: si no,
    // un fallo de SES (permisos, throttling, etc.) pierde el mensaje en
    // silencio porque el batchSize=1 lo marca como "procesado" igual.
    throw err;
  }
};

function sendResponse(status, message) {
  return {
    statusCode: status,
    body: JSON.stringify({ message }),
  };
}
