const router = require("express").Router();

const { getComments, createComment, deleteComment } = require("./controller");

const multer = require("multer");
const { migrate, download } = require("./evidence");
const BadRequestError = require("../../../core/errors/bad-request-error");
const fileUpload = multer({ limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 } }).single("file");

const auth = require("../../../core/middleware/auth");

// Require auth for all comment actions
router.get("/", auth, getComments);
router.post("/", auth, createComment);
router.delete("/:commentId", auth, deleteComment);
router.post("/:commentId/evidence/:index", auth, (req, res, next) => {
  fileUpload(req, res, error => next(error ? new BadRequestError("Upload one evidence file up to 5 MiB.") : undefined));
}, migrate);
router.get("/:commentId/evidence/:attachmentId", auth, download);

module.exports = router;
