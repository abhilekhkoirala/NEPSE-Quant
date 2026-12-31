// Sends one plain-text email over SMTP with TLS from the first byte (port 465).
// Set up for Gmail with an app password, but any provider with port 465 works.
import tls from "tls";

const TIMEOUT_MS = 20_000;

function mailConfig(env = process.env) {
  const user = String(env.LOGIN_EMAIL_USER || "").trim();
  const pass = String(env.LOGIN_EMAIL_PASSWORD || "").replace(/\s/g, ""); // Google shows it in groups of four
  if (!user || !pass) return null;
  return { user, pass, host: env.LOGIN_EMAIL_HOST || "smtp.gmail.com", port: Number(env.LOGIN_EMAIL_PORT) || 465 };
}

function sendMail({ to, subject, text }, config = mailConfig(), connect = tls.connect) {
  if (!config) return Promise.reject(new Error("LOGIN_EMAIL_USER and LOGIN_EMAIL_PASSWORD are not set."));
  if ([to, subject, config.user].some(v => /[\r\n<>]/.test(v))) return Promise.reject(new Error("Unsafe email header."));
  const message = [
    `From: NEPSEQuant <${config.user}>`, `To: <${to}>`, `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "",
    ...text.split("\n").map(l => (l.startsWith(".") ? `.${l}` : l)), ".",
  ].join("\r\n");
  const auth = Buffer.from(`\0${config.user}\0${config.pass}`).toString("base64");
  // What to send after each answer, and the answer that must come first.
  const steps = [
    [220, "EHLO nepsequant"], [250, `AUTH PLAIN ${auth}`], [235, `MAIL FROM:<${config.user}>`],
    [250, `RCPT TO:<${to}>`], [250, "DATA"], [354, message], [250, "QUIT"],
  ];

  return new Promise((resolve, reject) => {
    const socket = connect({ host: config.host, port: config.port, servername: config.host });
    let buffer = "", step = 0;
    const fail = err => { socket.destroy(); reject(err); };
    socket.setEncoding("utf8");
    socket.setTimeout(TIMEOUT_MS, () => fail(new Error("The mail server did not answer in time.")));
    socket.on("error", fail);
    socket.on("close", () => reject(new Error("The mail server closed the connection.")));
    socket.on("data", chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line[3] === "-") continue; // more lines of the same answer follow
        if (step >= steps.length) return;
        const [expected, command] = steps[step];
        // The answer never contains the password, so it is safe to log.
        if (Number(line.slice(0, 3)) !== expected) return fail(new Error(`The mail server refused at step ${step + 1}: ${line.slice(0, 200)}`));
        socket.write(`${command}\r\n`);
        step += 1;
        if (step === steps.length) { resolve(); socket.end(); }
      }
    });
  });
}

export { mailConfig, sendMail };
