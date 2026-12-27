import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import ipfsRoutes from "./routes/ipfsRoutes.js";
import auctionRoutes from "./routes/auctionRoutes.js";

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
    if (process.env.NODE_ENV !== "test") {
      console.log(
        `[${new Date().toISOString()}] ${req.method} ${req.originalUrl} ${res.statusCode} - ${durationMs.toFixed(2)}ms`
      );
    }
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

app.use("/api/v1/ipfs", ipfsRoutes);
app.use("/api/v1/auctions", auctionRoutes);

// 404 handler for undefined routes
app.use((req, res) => {
  res.status(404).json({
    status: "error",
    error: "Not Found",
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// Centralized error-handling middleware
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const isMalformedJson =
    err instanceof SyntaxError && err.status === 400 && "body" in err;
  const statusCode = isMalformedJson
    ? 400
    : err.statusCode || err.status || 500;
  const message = isMalformedJson
    ? "Invalid JSON payload"
    : statusCode >= 500 && !err.code
      ? "Internal Server Error"
      : err.message || "Internal Server Error";

  if (process.env.NODE_ENV !== "test") {
    console.error(`[ERROR] ${statusCode} - ${message}`);
  }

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
