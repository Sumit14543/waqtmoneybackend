import express from "express";
import multer from "multer";
import path from "path";
import crypto from "crypto";
import {
  getBlogs,
  getBlogBySlug,
  createBlog,
  updateBlog,
  deleteBlog,
} from "../controllers/blog.controller.js";
import { verifyAdminToken } from "../middleware/admin.middleware.js";
import {
  createUploadError,
  finalizeStagedUpload,
  getMulterUploadDestination,
  isAllowedUploadMimeOrExtension,
} from "../services/gcsStorage.service.js";
import { drainRequestBody } from "../utils/drainRequest.js";

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, getMulterUploadDestination());
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
    const uniqueName = `${Date.now()}-${crypto.randomUUID()}${ext}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB max
  fileFilter: (req, file, cb) => {
    if (isAllowedUploadMimeOrExtension(file, "image")) {
      cb(null, true);
    } else {
      cb(createUploadError("Only JPEGs, PNGs, or WebPs are allowed", 400));
    }
  },
});

const router = express.Router();

// Public routes
router.get("/", getBlogs);
router.get("/:slug", getBlogBySlug);

// Protected admin routes
router.post("/upload-inline-image", verifyAdminToken, upload.single("image"), async (req, res, next) => {
  try {
    if (!req.file) {
      await drainRequestBody(req);
      return res.status(400).json({ success: false, message: "No image file uploaded" });
    }
    const uploaded = await finalizeStagedUpload(req.file, { kind: "image" });
    return res.status(200).json({
      success: true,
      url: uploaded.publicUrl,
      storage: uploaded.storage,
      message: "Image uploaded successfully",
    });
  } catch (err) {
    next(err);
  }
});
router.post("/", verifyAdminToken, upload.single("image"), createBlog);
router.put("/:id", verifyAdminToken, upload.single("image"), updateBlog);
router.delete("/:id", verifyAdminToken, deleteBlog);

export default router;
