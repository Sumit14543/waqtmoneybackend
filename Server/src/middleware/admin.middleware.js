import jwt from "jsonwebtoken";
import { getJwtSecret } from "../configs/secrets.js";
import { drainRequestBody } from "../utils/drainRequest.js";

export const verifyAdminToken = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    await drainRequestBody(req);
    return res.status(401).json({
      success: false,
      message: "Access Denied: No Token Provided",
    });
  }

  const token = authHeader.split(" ")[1];

  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (decoded.role !== "admin") {
      await drainRequestBody(req);
      return res.status(403).json({
        success: false,
        message: "Forbidden: Access restricted to administrators",
      });
    }

    req.admin = decoded;
    next();
  } catch (error) {
    await drainRequestBody(req);
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token",
    });
  }
};
