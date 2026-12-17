import { AppError } from '../errors.js';

/** Every email sent while testing, in order. */
export const outbox = [];
/** Set `error` to make the next email fail while testing. */
export const mailFault = { error: null };

const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 };
const escape = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** In development without SMTP_URL, emails are printed instead of sent. */
export function createMailer({ NODE_ENV, SMTP_URL, MAIL_FROM }) {
  if (NODE_ENV === 'test') {
    return async (message) => {
      const { error } = mailFault;
      mailFault.error = null;
      if (error) throw error;
      outbox.push(message);
    };
  }
  if (!SMTP_URL) return async ({ to, subject, text }) => console.info(`\n--- Email to ${to}: ${subject}\n${text}\n---\n`);
  // Loaded when the first email goes out, not on every cold start of the API.
  let transport;
  return async (message) => {
    transport ??= (await import('nodemailer')).default.createTransport(SMTP_URL, { ...TIMEOUTS, from: MAIL_FROM });
    return transport.sendMail(message);
  };
}

const MAX_DETAIL = 300;
/** Hides addresses and anything with a password in it, such as the SMTP_URL. */
const hide = (text) => String(text ?? '')
  .replace(/\S+:\/\/\S*@\S*/g, '[address]')
  .replace(/[^\s<>"'():,]+(@|%40)[^\s<>"'():,]+/g, '[email]')
  .slice(0, MAX_DETAIL);

/** What the mail server said, safe to log and to show the Admin. */
export const mailError = (error) => ({
  code: error?.code ?? error?.name ?? 'UNKNOWN',
  responseCode: error?.responseCode ?? null,
  message: hide(error?.response ?? error?.message),
});

/** Sends now, for an Admin who is waiting: a failure is logged and reported to them. */
export async function deliver(config, message) {
  try {
    await createMailer(config)(message);
  } catch (error) {
    const details = mailError(error);
    console.error('Email failed', JSON.stringify(details));
    throw new AppError(502, 'EMAIL_FAILED', details);
  }
}

/** For the Admin, to their own address. Without SMTP_URL nothing would really be sent, so they are told. */
export async function sendTestEmail(config, to) {
  if (config.NODE_ENV !== 'test' && !config.SMTP_URL) throw new AppError(503, 'EMAIL_NOT_CONFIGURED');
  await deliver(config, {
    to,
    subject: 'সালাহ৪০: পরীক্ষামূলক ইমেইল / Salah40: test email',
    text: 'ইমেইল পাঠানো কাজ করছে। / Sending email works.',
  });
}

const paragraph = (lang, text) => `<p lang="${lang}" style="margin:0 0 12px;font-size:16px;line-height:1.7">${escape(text)}</p>`;

/** A button, its address in full for anyone whose button does not work, and both languages. */
function layout({ heading, bangla, english, button, link }) {
  const url = escape(link);
  const html = `<!doctype html><html lang="bn"><body style="margin:0;background:#f4f6fa;font-family:Arial,'Noto Sans Bengali',sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
<div style="background:#0b1b3a;border-radius:16px 16px 0 0;padding:20px;text-align:center;color:#fff;font-size:24px;font-weight:bold">Salah<span style="color:#29b6f6">4</span><span style="color:#ffb547">0</span></div>
<div style="background:#fff;border-radius:0 0 16px 16px;padding:24px">
<h1 style="margin:0 0 16px;font-size:20px;line-height:1.5">${escape(heading)}</h1>
${paragraph('bn', bangla)}${paragraph('en', english)}
<p style="margin:24px 0;text-align:center"><a href="${url}" style="display:inline-block;background:#e5232a;color:#fff;text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px">${escape(button)}</a></p>
<p style="margin:0;font-size:13px;line-height:1.6;color:#526079;word-break:break-all">${url}</p>
</div></div></body></html>`;
  return { html, text: `${heading}\n\n${bangla}\n\n${english}\n\n${link}` };
}

export const resetEmail = ({ link }) => ({
  subject: 'সালাহ৪০: নতুন পাসওয়ার্ড / Salah40: new password',
  ...layout({
    heading: 'নতুন পাসওয়ার্ড দিন / Set a new password', button: 'পাসওয়ার্ড বদলান / Change password', link,
    bangla: 'নিচের বাটনে চাপ দিয়ে নতুন পাসওয়ার্ড দিন। লিংকটি ১ ঘণ্টা পর্যন্ত এবং একবারই কাজ করবে। আপনি না চেয়ে থাকলে কিছু করতে হবে না।',
    english: 'Press the button to set a new password. The link works once, for 1 hour. If you did not ask for it, ignore this email.',
  }),
});

export const welcomeEmail = ({ name, link }) => ({
  subject: 'সালাহ৪০-এ স্বাগতম / Welcome to Salah40',
  ...layout({
    heading: `আসসালামু আলাইকুম, ${name}`, button: 'পাসওয়ার্ড দিন / Set your password', link,
    bangla: 'এডমিন আপনাকে সালাহ৪০-এর মেন্টর করেছেন। নিচের বাটনে চাপ দিয়ে পাসওয়ার্ড দিন, অথবা এই ইমেইলের Google অ্যাকাউন্ট দিয়ে সাইন ইন করুন। লিংকটি ২৪ ঘণ্টা পর্যন্ত এবং একবারই কাজ করবে।',
    english: 'The Admin has made you a Salah40 mentor. Press the button to set your password, or sign in with the Google account of this email. The link works once, for 24 hours.',
  }),
});
