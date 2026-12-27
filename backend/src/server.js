import express from "express";
import cors from "cors";
import dotenv from "dotenv";

import ipfsRoutes from "./routes/ipfsRoutes.js";
import auctionRoutes from "./routes/auctionRoutes.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// Health check endpoint
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "trustbid-backend" });
});

app.use("/api/v1/ipfs", ipfsRoutes);
app.use("/api/v1/auctions", auctionRoutes);

// 404 handler for undefined routes
app.use((req, res) => {
  res.status(404).json({
    status: "error",
    message: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

// Centralized error-handling middleware
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const statusCode = err.statusCode || err.status || 500;
  const safeMessage =
    statusCode >= 500 && !err.code
      ? "Internal Server Error"
      : err.message || "Internal Server Error";

  if (process.env.NODE_ENV !== "test") {
    console.error(`[Error] ${req.method} ${req.originalUrl}:`, safeMessage);
  }

  res.status(statusCode).json({
    status: "error",
    message: safeMessage,
  });
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`TrustBid backend running on port ${PORT}`);
  });
}

export default app;
