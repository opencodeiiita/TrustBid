import { Router } from "express";

const router = Router();

// Placeholder routes for off-chain auction metadata cache
router.get("/", (_req, res) => {
  res.status(200).json({
    status: "ok",
    auctions: [],
    message: "Placeholder — wire to on-chain events or indexer",
  });
});

router.get("/:id", (req, res) => {
  res.status(200).json({
    status: "ok",
    auctionId: req.params.id,
    message: "Placeholder auction details",
  });
});

export default router;
