import express from "express";

const router = express.Router();

// Placeholder routes for off-chain auction metadata and listings
router.get("/", (_req, res) => {
  res.status(200).json({
    status: "ok",
    auctions: [],
    message: "Placeholder auction list — pending on-chain indexer integration",
  });
});

router.get("/:id", (req, res) => {
  res.status(200).json({
    status: "ok",
    auctionId: req.params.id,
    auction: null,
    message: "Placeholder auction detail — pending on-chain indexer integration",
  });
});

export default router;
