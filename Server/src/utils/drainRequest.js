const DEFAULT_MAX_DRAIN_BYTES = 10 * 1024 * 1024;
const DEFAULT_DRAIN_TIMEOUT_MS = 2500;

export const isMultipartRequest = (req) =>
  String(req?.headers?.["content-type"] || "")
    .toLowerCase()
    .includes("multipart/form-data");

export const hasUnreadRequestBody = (req) => {
  if (!req || req.complete || req.readableEnded || req.readable === false) {
    return false;
  }

  if (isMultipartRequest(req)) {
    return true;
  }

  const contentLength = Number.parseInt(String(req.headers?.["content-length"] || "0"), 10);
  if (Number.isFinite(contentLength) && contentLength > 0) {
    return true;
  }

  return Boolean(req.headers?.["transfer-encoding"]);
};

/**
 * Safely drains an unread HTTP request stream before sending an early error
 * response (400/401/403/410/429) so Apache mod_proxy / Cloudflare does not
 * convert an early response into a CORS-less 502 Bad Gateway.
 */
export const drainRequestBody = (
  req,
  {
    maxBytes = DEFAULT_MAX_DRAIN_BYTES,
    timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  } = {},
) => {
  if (!hasUnreadRequestBody(req) || typeof req.resume !== "function" || typeof req.on !== "function") {
    return Promise.resolve({ drained: false, bytesRead: 0, reason: "no_unread_body" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let bytesRead = 0;
    let timer = null;

    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("close", onClose);
      req.removeListener("error", onError);
      resolve({ drained: true, bytesRead, reason });
    };

    const onData = (chunk) => {
      bytesRead += chunk?.length || 0;
      if (bytesRead >= maxBytes) {
        if (typeof req.pause === "function") {
          req.pause();
        }
        finish("max_bytes_reached");
      }
    };

    const onEnd = () => finish("end");
    const onClose = () => finish("close");
    const onError = () => finish("error");

    timer = setTimeout(() => {
      if (typeof req.pause === "function") {
        req.pause();
      }
      finish("timeout");
    }, timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("close", onClose);
    req.on("error", onError);

    try {
      req.resume();
    } catch {
      finish("resume_error");
    }
  });
};
