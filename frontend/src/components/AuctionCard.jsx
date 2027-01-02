import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import PhaseBadge from "./PhaseBadge";
import CountdownTimer from "./CountdownTimer";
import "./AuctionCard.css";

const PHASE_CONFIG = {
  COMMIT: {
    label: "Commit ends in",
    deadlineKey: "commitDeadline",
    expiredText: "Commit deadline expired",
    badgeColor: "light-dark(#075985, #7dd3fc)",
  },
  REVEAL: {
    label: "Reveal ends in",
    deadlineKey: "revealDeadline",
    expiredText: "Reveal deadline expired",
    badgeColor: "light-dark(#854000, #fbbf24)",
  },
  ENDED: {
    statusText: "Auction ended",
    badgeColor: "light-dark(#475569, #cbd5e1)",
  },
  SETTLED: {
    statusText: "Auction settled",
    badgeColor: "light-dark(#06603e, #6ee7a8)",
  },
  DISPUTED: {
    statusText: "Under dispute",
    badgeColor: "light-dark(#991b1b, #ff9999)",
  },
};

/**
 * AuctionCard displays one auction (live on-chain or preview) with its photo,
 * badge, identifiers, active phase countdown (or terminal status), and link to /auction/:id.
 */
export default function AuctionCard({ auction, onDeadlineExpired }) {
  const normalizedPhase = String(auction.phase ?? "").trim().toUpperCase();
  const phaseConfig = PHASE_CONFIG[normalizedPhase];
  const isActivePhase = Boolean(phaseConfig?.deadlineKey) && !auction.isDisputed;
  const deadline = isActivePhase ? auction[phaseConfig.deadlineKey] : null;
  const hasValidDeadline = isActivePhase && Number.isSafeInteger(deadline) && deadline > 0;

  const [failedSrc, setFailedSrc] = useState(null);
  const [expiredDeadline, setExpiredDeadline] = useState(() =>
    hasValidDeadline && deadline <= Math.floor(Date.now() / 1000) ? deadline : null
  );

  useEffect(() => {
    if (!hasValidDeadline) return undefined;

    let timeout;
    let notified = false;

    function checkExpiry() {
      const now = Math.floor(Date.now() / 1000);
      if (now >= deadline) {
        setExpiredDeadline(deadline);
        if (!notified && typeof onDeadlineExpired === "function") {
          notified = true;
          onDeadlineExpired(auction.auctionId ?? auction.id);
        }
        return;
      }
      setExpiredDeadline(null);
      timeout = setTimeout(checkExpiry, 1000 - (Date.now() % 1000));
    }

    function handleResume() {
      clearTimeout(timeout);
      checkExpiry();
    }

    const now = Math.floor(Date.now() / 1000);
    timeout = setTimeout(checkExpiry, now >= deadline ? 0 : 1000 - (Date.now() % 1000));
    window.addEventListener("focus", handleResume);
    document.addEventListener("visibilitychange", handleResume);

    return () => {
      clearTimeout(timeout);
      window.removeEventListener("focus", handleResume);
      document.removeEventListener("visibilitychange", handleResume);
    };
  }, [hasValidDeadline, deadline, onDeadlineExpired, auction.auctionId, auction.id]);

  const isExpired = hasValidDeadline && expiredDeadline === deadline;
  const showImage = Boolean(auction.image) && failedSrc !== auction.image;
  const imageAlt = auction.imageAlt || auction.title;
  const auctionLink = auction.isLive
    ? `/auction/${auction.id}?live=1`
    : `/auction/${auction.id}`;
  const displaySeller = auction.shortSeller || auction.seller;

  return (
    <article className="auction-card">
      <div className="auction-card-media">
        {showImage ? (
          <img
            src={auction.image}
            alt={imageAlt}
            className="auction-card-image"
            loading="lazy"
            decoding="async"
            onError={() => setFailedSrc(auction.image)}
          />
        ) : (
          <div className="auction-card-image-fallback" role="img" aria-label={imageAlt}>
            <span>Image unavailable</span>
          </div>
        )}
        {/* Pass light-dark() at runtime so Vite/LightningCSS doesn't bind it to OS prefers-color-scheme. */}
        <div
          className="auction-card-badge"
          style={phaseConfig?.badgeColor ? { "--card-phase-color": phaseConfig.badgeColor } : undefined}
        >
          <PhaseBadge phase={normalizedPhase} />
        </div>
      </div>

      <div className="auction-card-body">
        <h2 className="auction-card-title">{auction.title}</h2>

        <dl className="auction-card-meta">
          {auction.isLive && (
            <div className="auction-card-row">
              <dt>Auction ID</dt>
              <dd>#{auction.auctionId}</dd>
            </div>
          )}
          <div className="auction-card-row">
            <dt>NFT token ID</dt>
            <dd>#{auction.tokenId}</dd>
          </div>
          <div className="auction-card-row">
            <dt>Seller</dt>
            <dd className="auction-card-mono" title={auction.seller}>
              {displaySeller}
            </dd>
          </div>
          <div className="auction-card-row">
            <dt>Metadata CID</dt>
            <dd className="auction-card-mono" title={auction.cid}>
              {auction.cid}
            </dd>
          </div>
        </dl>

        <div className="auction-card-divider" aria-hidden="true" />

        <dl className="auction-card-meta">
          <div className="auction-card-row">
            <dt>Starting price</dt>
            <dd className="auction-card-price">{auction.startPrice}</dd>
          </div>
          <div className="auction-card-row">
            <dt>Minimum deposit</dt>
            <dd className="auction-card-price">{auction.minDeposit}</dd>
          </div>
        </dl>

        <div className="auction-card-status">
          {isActivePhase ? (
            hasValidDeadline ? (
              isExpired ? (
                <div className="auction-card-expiry-row">
                  <span>{phaseConfig.label}</span>
                  <span className="auction-card-expired" role="status">
                    {phaseConfig.expiredText}
                  </span>
                </div>
              ) : (
                <CountdownTimer deadline={deadline} label={phaseConfig.label} />
              )
            ) : (
              <div className="auction-card-status-row">
                <span>Status</span>
                <strong>Deadline unavailable</strong>
              </div>
            )
          ) : (
            <div className="auction-card-status-row">
              <span>Status</span>
              <strong>{phaseConfig?.statusText || "Status unavailable"}</strong>
            </div>
          )}
        </div>

        <Link
          to={auctionLink}
          className="btn-primary auction-card-action"
          aria-label={`View Auction: ${auction.title}`}
        >
          View Auction
        </Link>
      </div>
    </article>
  );
}
