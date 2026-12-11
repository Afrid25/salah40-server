import nodemailer from 'nodemailer';

/** Real email when SMTP is set; otherwise printed, which config refuses in production. */
export function createMailer(config) {
  if (!config.SMTP_URL) {
    return { send: async ({ to, subject, text }) => console.info(`[development email]\nTo: ${to}\n${subject}\n${text}`) };
  }
  const transport = nodemailer.createTransport(config.SMTP_URL);
  return { send: ({ to, subject, text }) => transport.sendMail({ from: config.MAIL_FROM, to, subject, text }) };
}
