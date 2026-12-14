import express from "express";
import crypto from "crypto";
import multer from "multer";
import path from "path";
import {
  requireApplicationSession,
  requireApplicationSessionOrMatchingContact,
} from "../middleware/applicationSession.middleware.js";
import { verifyAdminToken } from "../middleware/admin.middleware.js";
import {
  applyLoan,
  checkActiveApplication,
  createRepaymentPaymentOrder,
  getApplicationUan,
  getIfscDetails,
  getApp,
  getRepaymentDetails,
  getRepaymentPaymentStatus,
  handleCashfreeRepaymentWebhook,
  recoverApplicationSession,
  sendRepaymentOtp,
  saveContactQuery,
  saveHeroLead,
  updateApp,
  updateBankDetailsApp,
  updateReferenceDetailsApp,
  updateWorkDetailsApp,
  verifyRepaymentOtp,
  resyncAadhaarLeads,
} from "../controllers/application.controller.js";
import {
  createUploadError,
  finalizeStagedUpload,
  finalizeStagedUploadsParallel,
  getMulterUploadDestination,
  isAllowedUploadMimeOrExtension,
} from "../services/gcsStorage.service.js";
import { drainRequestBody } from "../utils/drainRequest.js";

const router = express.Router();

const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_SIZE_BYTES = 50 * 1024 * 1024;
const mimeExtensionMap = {
  "application/pdf": ".pdf",
  "application/x-pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/mpeg": ".mpeg",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};

const buildSafeUploadFilename = (file) => {
  const originalExtension = path.extname(file.originalname || "").toLowerCase();
  const mime = String(file.mimetype || "").trim().toLowerCase();
  const extension = mimeExtensionMap[mime] || originalExtension || ".bin";
  const originalBase = path.basename(file.originalname || "upload", originalExtension);
  const safeBase = originalBase
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "upload";

  return `${Date.now()}-${crypto.randomUUID()}-${safeBase}${extension}`;
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, getMulterUploadDestination());
  },
  filename: (req, file, cb) => {
    cb(null, buildSafeUploadFilename(file));
  },
});

const documentUpload = multer({
  storage,
  limits: {
    fileSize: MAX_DOCUMENT_SIZE_BYTES,
    files: 3,
  },
  fileFilter: (req, file, cb) => {
    if (!isAllowedUploadMimeOrExtension(file, "document")) {
      cb(createUploadError("Only PDF, JPG, PNG, or WEBP documents are allowed"));
      return;
    }

    cb(null, true);
  },
});

const videoUpload = multer({
  storage,
  limits: {
    fileSize: MAX_VIDEO_SIZE_BYTES,
    files: 1,
  },
  fileFilter: (req, file, cb) => {
    if (!isAllowedUploadMimeOrExtension(file, "video")) {
      cb(createUploadError("Only MP4, MPEG, MOV, or WEBM videos are allowed"));
      return;
    }

    cb(null, true);
  },
});

const documentColumnMap = {
  selfie_photo: "selfie_photo",
  current_salary_slip: "salary_slip_current",
};

const fallbackDocumentColumns = [
  "selfie_photo",
  "salary_slip_current",
];

router.post("/check-active-application", checkActiveApplication);
router.post("/apply", applyLoan);
router.get("/admin/resync-aadhaar", verifyAdminToken, resyncAadhaarLeads);
router.post("/lead", saveHeroLead);
router.post("/contact", saveContactQuery);
router.post("/repayment/send-otp", sendRepaymentOtp);
router.post("/repayment/verify-otp", verifyRepaymentOtp);
router.post("/repayment/create-payment-order", createRepaymentPaymentOrder);
router.get("/repayment/details/:id", getRepaymentDetails);
router.get("/repayment/payment-status/:orderId", getRepaymentPaymentStatus);
router.post("/repayment/cashfree-webhook", handleCashfreeRepaymentWebhook);
router.post("/recover-session", recoverApplicationSession);
router.get("/ifsc/:ifsc", getIfscDetails);
router.get("/uan/:id", requireApplicationSession, getApplicationUan);
router.get("/:id", requireApplicationSession, getApp);
router.put("/update", requireApplicationSession, updateApp);
router.put("/work-details", requireApplicationSession, updateWorkDetailsApp);
router.put("/bank-details", requireApplicationSession, updateBankDetailsApp);
router.put("/reference-details", requireApplicationSession, updateReferenceDetailsApp);

// Selfie verification plus one optional salary slip upload
router.post("/upload-docs", documentUpload.any(), requireApplicationSessionOrMatchingContact, async (req, res, next) => {
  try {
    const parseDocumentTypes = () => {
      try {
        return JSON.parse(req.body.documentTypes || "[]");
      } catch {
        return [];
      }
    };

    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      await drainRequestBody(req);
      return res.status(400).json({
        success: false,
        message: "At least one document file is required",
      });
    }

    const uploadedResults = await finalizeStagedUploadsParallel(files, { kind: "document" });
    const documentTypes = parseDocumentTypes();

    uploadedResults.forEach((uploaded, index) => {
      const file = files[index];
      const documentType = documentTypes[index] || {};
      const columnName =
        documentColumnMap[documentType.id] ||
        documentColumnMap[file?.fieldname] ||
        fallbackDocumentColumns[index];

      if (columnName) {
        req.body[columnName] = uploaded.relativePath;
      }
    });

    delete req.body.documentTypes;
    req.body.current_step = req.body.current_step || "documents_uploaded";
    return next();
  } catch (err) {
    return next(err);
  }
}, updateApp);

router.post("/upload-video-kyc", videoUpload.single("video"), requireApplicationSessionOrMatchingContact, async (req, res, next) => {
  try {
    if (!req.file) {
      await drainRequestBody(req);
      return res.status(400).json({
        success: false,
        message: "Video file is required",
      });
    }

    const uploaded = await finalizeStagedUpload(req.file, { kind: "video" });
    req.body.video_kyc = uploaded.relativePath;
    req.body.current_step = "video_kyc_completed";
    return next();
  } catch (err) {
    return next(err);
  }
}, updateApp);

export default router;
