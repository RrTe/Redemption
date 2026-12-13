const fs = require("fs");
const path = require("path");
const winston = require("winston");

const plainLineFormat = winston.format.printf((info) => {
  const { timestamp, level, message, ...meta } = info;
  const metaString = Object.keys(meta).length ? JSON.stringify(meta) : "";
  return `${timestamp} [${level}] ${message}${metaString ? " " + metaString : ""}`;
});

const transports = [
  new winston.transports.Console({
    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.colorize(),
      plainLineFormat,
    ),
  }),
];

const logFilePath = process.env.LOG_FILE || process.env.SERVER_LOG_FILE || "";
if (logFilePath) {
  const resolvedPath = path.resolve(logFilePath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  transports.push(
    new winston.transports.File({
      filename: resolvedPath,
      format: winston.format.combine(
        winston.format.timestamp(),
        plainLineFormat,
      ),
    }),
  );
}

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || "info",
  transports,
});

module.exports = logger;
