import express from "express";
import cors from "cors";
import morgan from "morgan";
import dotenv from "dotenv";

import auctionRoutes from "./routes/auctionRoutes.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Essential middleware
app.use(cors());
app.use(express.json());
app.use(morgan("dev"));

// Health check endpoint
app.get("/api/v1/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "trustbid-backend" });
});

// Versioned API routes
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
  console.error(`[Error] ${req.method} ${req.originalUrl}:`, err.message);

  res.status(statusCode).json({
    status: "error",
    message: err.message || "Internal Server Error",
    ...(process.env.NODE_ENV === "development" && { stack: err.stack }),
  });
});

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`TrustBid backend running on port ${PORT}`);
  });
}

export default app;
