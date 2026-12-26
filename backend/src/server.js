import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import multer from "multer";
import auctionRoutes from "./routes/auctionRoutes.js";
import ipfsRoutes from "./routes/ipfsRoutes.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 5000;

// Essential middleware
app.use(cors());

// HTTP request logging middleware
app.use((req, res, next) => {
  const startTime = process.hrtime.bigint();
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startTime) / 1e6;
    console.log(
      `[${new Date().toISOString()}] ${req.method} ${req.originalUrl} ${res.statusCode} - ${durationMs.toFixed(2)}ms`
    );
  });
  next();
});

app.use(express.json());

// Versioned API routes
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "trustbid-backend",
  });
});

app.use("/api/v1/auctions", auctionRoutes);
app.use("/api/v1/ipfs", ipfsRoutes);

// 404 handler for undefined routes
app.use((req, res) => {
  res.status(404).json({
    status: "error",
    error: "Not Found",
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// Translate Multer upload errors into safe 400 Bad Request responses
function formatMulterError(err) {
  switch (err.code) {
    case "LIMIT_FILE_SIZE":
      return "Each file must not exceed 5 MB.";
    case "LIMIT_FILE_COUNT":
      return "Maximum of 3 files allowed per request.";
    case "LIMIT_UNEXPECTED_FILE":
      return `Unexpected or duplicate file field: "${err.field}".`;
    default:
      return err.message || "Invalid multipart file upload.";
  }
}

// Centralized error-handling middleware
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const isMalformedJson =
    err instanceof SyntaxError && err.status === 400 && "body" in err;
  const isMulterError = err instanceof multer.MulterError;

  const statusCode =
    isMalformedJson || isMulterError
      ? 400
      : err.status || err.statusCode || 500;
  const message = isMalformedJson
    ? "Invalid JSON payload"
    : isMulterError
      ? formatMulterError(err)
      : err.message || "Internal Server Error";

  console.error(`[ERROR] ${statusCode} - ${message}`);

  res.status(statusCode).json({
    status: "error",
    error: statusCode >= 500 ? "Internal Server Error" : "Request Error",
    message,
  });
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`TrustBid backend server running on port ${PORT}`);
  });
}

export default app;
