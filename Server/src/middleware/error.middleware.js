import fs from "fs/promises";
import logger from "../utils/logger.js";
import { drainRequestBody, hasUnreadRequestBody } from "../utils/drainRequest.js";

const normalizeErrorMessage = (message) => String(message || "").trim();

const cleanupMulterTempFiles = (req) => {
  const files = [
    ...(Array.isArray(req?.files) ? req.files : []),
    ...(req?.file ? [req.file] : []),
  ];

  return Promise.all(
    files
      .map((file) => file?.path)
      .filter(Boolean)
      .map((filePath) => fs.unlink(filePath).catch(() => null)),
  );
};

const sendErrorResponse = (err, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const isProduction = process.env.NODE_ENV === "production" || process.env.APP_ENV === "production";
  const isDbConnectionError =
    err?.code === "ECONNREFUSED" ||
    err?.code === "PROTOCOL_CONNECTION_LOST" ||
    err?.fatal === true;

  const isMulterError = err?.name === "MulterError";
  const statusCode = isDbConnectionError
    ? 503
    : isMulterError
      ? 400
      : err.statusCode || err.status || 500;

  const productionMessage =
    statusCode >= 500
      ? "Something went wrong. Please try again shortly."
      : normalizeErrorMessage(err.message) || "Something went wrong";
  const response = {
    success: false,
    message: isDbConnectionError
      ? isProduction
        ? "Service temporarily unavailable. Please try again shortly."
        : "Database is not reachable. Please start MySQL and try again."
      : isProduction
        ? productionMessage
        : normalizeErrorMessage(err.message) || "Something went wrong",
  };

  if (err?.crmResponse && typeof err.crmResponse === "object") {
    Object.assign(response, err.crmResponse, {
      success: false,
      message: err.crmResponse.message || response.message,
    });
  }

  if (err.details && !isProduction) {
    response.details = err.details;
  }

  return res.status(statusCode).json(response);
};

export const errorHandler = (err, req, res, next) => {
  const isProduction = process.env.NODE_ENV === "production" || process.env.APP_ENV === "production";
  logger.error("Error:", isProduction ? err.message : err);

  const cleanupPromise = cleanupMulterTempFiles(req);
  if (!hasUnreadRequestBody(req)) {
    return sendErrorResponse(err, res, next);
  }

  return Promise.all([drainRequestBody(req), cleanupPromise]).then(() =>
    sendErrorResponse(err, res, next),
  );
};
