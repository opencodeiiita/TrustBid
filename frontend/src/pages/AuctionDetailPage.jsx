import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ethers } from "ethers";
import PhaseBadge from "../components/PhaseBadge";
import CountdownTimer from "../components/CountdownTimer";
import EventTimeline from "../components/EventTimeline";
import { MOCK_AUCTIONS, SESSION_START_SECONDS } from "../data/mockAuctions";
import {
  createReadOnlyAuctionContract,
  fetchSingleLiveAuction,
  readBlockchainConfig,
} from "../services/auctionIndexerService";
import { createIpfsMetadataClient } from "../services/ipfsService";
import {
  computeBidCommitment,
  validateBidAmount,
  validateBidInputs,
  validateDepositAmount,
  validateSecret,
} from "../services/contractService";
import "./AuctionDetailPage.css";

const PHASES = ["COMMIT", "REVEAL", "ENDED", "SETTLED", "DISPUTED"];
const PREVIEW_BIDDER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

// Detail-only metadata merged with the shared MOCK_AUCTIONS entries from HomePage.jsx
// so images, asset metadata, and active deadlines stay identical across both pages.
const AUCTION_DETAIL_EXTRAS = {
  1: {
    description:
      "Vintage 1968 stainless-steel reference 5513 diver with original meters-first matte dial, matching tritium hands, and archived service records.",
    fullCid: "QmX9a7bK2mN8vP4qR6sT1uW3yZ5cD7eF9gH2jL4k2P",
    fallbackRevealOffset: 2 * 3600 + 15 * 60 + 40,
    winner: "0x3A9f...82D1",
    winningBid: "3.20 ETH",
    refundableBalance: "0.50 ETH",
    dispute: {
      id: "DSP-104",
      reason:
        "Buyer requested verification of caseback serial engraving against submitted ownership certificate.",
      status: "Under DAO Review (Mock)",
    },
    documents: {
      photo: {
        title: "Asset Photograph",
        cid: "ipfs://QmX9aPhoto...4k2P",
        fileType: "High-Res Mock Image",
        summary: "Front dial and bezel photograph packaged for mock IPFS preview.",
      },
      ownership: {
        title: "Ownership Certificate",
        cid: "ipfs://QmX9aOwner...8n1Q",
        fileType: "Mock PDF Summary",
        summary: "Mock provenance record referencing Ref. 5513 serial range and transfer custody.",
      },
      inspection: {
        title: "Inspection Report",
        cid: "ipfs://QmX9aInsp...2r7M",
        fileType: "Mock Condition Report",
        summary:
          "Simulated horology check covering movement amplitude, crystal, and clasp authenticity.",
      },
    },
  },
  2: {
    description:
      "Fleet-maintained 2021 electric sedan lot with clean title documentation, battery health diagnostic printout, and 150-point mechanical checklist.",
    fullCid: "QmP3k9L2vB4nM6xC8zQ1wE5rT7yU9iO2pA4sD8mR1",
    fallbackCommitOffset: 4 * 3600 + 20 * 60 + 15,
    winner: "0x91B2...6eF0",
    winningBid: "21.40 ETH",
    refundableBalance: "2.00 ETH",
    dispute: {
      id: "DSP-109",
      reason: "Odometer discrepancy check requested prior to escrow release.",
      status: "Under DAO Review (Mock)",
    },
    documents: {
      photo: {
        title: "Asset Photograph",
        cid: "ipfs://QmP3Photo...8mR1",
        fileType: "High-Res Mock Image",
        summary: "Exterior three-quarter profile photo for mock lot preview.",
      },
      ownership: {
        title: "Ownership Certificate",
        cid: "ipfs://QmP3Title...5tY2",
        fileType: "Mock Title Deed",
        summary: "Mock vehicle title and VIN registration excerpt prepared for preview.",
      },
      inspection: {
        title: "Inspection Report",
        cid: "ipfs://QmP3Insp...9kW4",
        fileType: "Mock Diagnostic PDF",
        summary: "Simulated 150-point inspection summary showing 94% battery state of health.",
      },
    },
  },
  3: {
    description:
      "1-of-1 generative glass sculpture edition minted under TrustBid's ERC-721 registry with archival master render and signed artist provenance.",
    fullCid: "QmA7d4F6gH8jK2lM9nP1qR3sT5vW7xY9bC1dE2zW9",
    fallbackCommitOffset: 5 * 3600 + 10 * 60,
    fallbackRevealOffset: 1 * 3600 + 45 * 60,
    winner: "0x3A9f...82D1",
    winningBid: "3.20 ETH",
    refundableBalance: "0.25 ETH",
    dispute: {
      id: "DSP-112",
      reason: "Metadata hash mismatch review requested by a secondary bidder.",
      status: "Under DAO Review (Mock)",
    },
    documents: {
      photo: {
        title: "Asset Photograph",
        cid: "ipfs://QmA7Photo...2zW9",
        fileType: "Archival Mock Render",
        summary: "Full-resolution exhibition render for Genesis Digital Artwork #04.",
      },
      ownership: {
        title: "Ownership Certificate",
        cid: "ipfs://QmA7Cert...6pL3",
        fileType: "Mock Artist Certificate",
        summary: "Mock signed edition certificate linking Token #8 to the creator studio.",
      },
      // Optional document intentionally omitted to demonstrate graceful missing-document handling
      inspection: null,
    },
  },
  4: {
    description:
      "Classic 50mm f/2 Summicron collapsible rangefinder lens with original metal hood, aperture blade check, and collector storage case.",
    fullCid: "QmD5h8J2kL4mN6pQ8rS1tU3vW5xY7zA9bC2dE7vN3",
    fallbackCommitOffset: 3 * 3600 + 30 * 60,
    fallbackRevealOffset: 1 * 3600 + 20 * 60,
    winner: "0x6C2e...19aB",
    winningBid: "1.95 ETH",
    refundableBalance: "0.30 ETH",
    dispute: {
      id: "DSP-118",
      reason:
        "Winning bidder reported minor internal haze not noted in the original condition summary.",
      status: "Under DAO Review (Mock)",
    },
    documents: {
      photo: {
        title: "Asset Photograph",
        cid: "ipfs://QmD5Photo...7vN3",
        fileType: "High-Res Mock Image",
        summary: "Front element and barrel macro photograph for mock preview.",
      },
      ownership: {
        title: "Ownership Certificate",
        cid: "ipfs://QmD5Owner...4cV8",
        fileType: "Mock Receipt Record",
        summary: "Mock collector purchase invoice and serial registration summary.",
      },
      inspection: {
        title: "Inspection Report",
        cid: "ipfs://QmD5Insp...1mB5",
        fileType: "Mock Optical Report",
        summary: "Simulated optical bench test notes currently referenced in the mock dispute.",
      },
    },
  },
};

const MOCK_AUCTION_DETAILS = Object.fromEntries(
  MOCK_AUCTIONS.map((shared) => {
    const extra = AUCTION_DETAIL_EXTRAS[shared.id] || {};
    return [
      shared.id,
      {
        ...shared,
        ...extra,
        startPriceEth: String(shared.startPrice).replace(/\s*ETH$/i, ""),
        minDepositEth: String(shared.minDeposit).replace(/\s*ETH$/i, ""),
        commitDeadline:
          shared.commitDeadline ??
          (extra.fallbackCommitOffset ? SESSION_START_SECONDS + extra.fallbackCommitOffset : null),
        revealDeadline:
          shared.revealDeadline ??
          (extra.fallbackRevealOffset ? SESSION_START_SECONDS + extra.fallbackRevealOffset : null),
      },
    ];
  })
);

function buildPhaseEvents(auction, phase) {
  const base = [
    {
      id: "ev-created",
      name: "Auction Created",
      category: "created",
      description: `Mock auction #${auction.id} created for ${auction.title} (Token #${auction.tokenId}) with ${auction.startPrice} reserve.`,
      timestamp: "2027-01-01 09:00 UTC",
      actor: auction.seller,
      reference: `ipfs://${auction.cid}`,
    },
    {
      id: "ev-commit-1",
      name: "Bid Committed",
      category: "commit",
      description:
        "Sealed bid commitment recorded. Bid amount and secret passphrase remain hidden.",
      timestamp: "2027-01-01 11:14 UTC",
      actor: "0x3A9f...82D1",
      reference: "0x8f4c...21a9",
    },
    {
      id: "ev-commit-2",
      name: "Bid Committed",
      category: "commit",
      description:
        "Sealed bid commitment recorded. Bid amount and secret passphrase remain hidden.",
      timestamp: "2027-01-01 12:42 UTC",
      actor: "0x7099...79C8",
      reference: "0x4e1b...9c04",
    },
  ];

  if (phase === "COMMIT") {
    return base;
  }

  const revealed = [
    ...base,
    {
      id: "ev-reveal-1",
      name: "Bid Revealed",
      category: "reveal",
      description: `Bidder verified their sealed commitment with a valid revealed bid of ${auction.winningBid}.`,
      timestamp: "2027-01-01 18:10 UTC",
      actor: auction.winner,
      reference: "Mock Reveal #1",
    },
    {
      id: "ev-reveal-2",
      name: "Bid Revealed",
      category: "reveal",
      description: `Non-winning bidder verified a valid commitment of ${auction.startPrice} and qualified for deposit refund.`,
      timestamp: "2027-01-01 18:35 UTC",
      actor: "0x7099...79C8",
      reference: "Mock Reveal #2",
    },
  ];

  if (phase === "REVEAL" || phase === "ENDED") {
    return revealed;
  }

  if (phase === "DISPUTED") {
    return [
      ...revealed,
      {
        id: "ev-dispute",
        name: "Dispute Raised",
        category: "dispute",
        description: `Mock dispute ${auction.dispute.id} opened. Settlement and fund release are paused pending DAO review.`,
        timestamp: "2027-01-01 20:05 UTC",
        actor: auction.winner,
        reference: auction.dispute.id,
      },
    ];
  }

  // SETTLED
  return [
    ...revealed,
    {
      id: "ev-winner",
      name: "Winner Selected",
      category: "settlement",
      description: `${auction.winner} selected as highest valid revealed bidder at ${auction.winningBid}.`,
      timestamp: "2027-01-01 21:00 UTC",
      actor: "AuctionHouse (Mock)",
      reference: `Winning Bid ${auction.winningBid}`,
    },
    {
      id: "ev-payment",
      name: "Payment Released",
      category: "settlement",
      description: `Escrowed winning payment of ${auction.winningBid} marked released to seller ${auction.seller}.`,
      timestamp: "2027-01-01 21:01 UTC",
      actor: auction.seller,
      reference: "Mock Settlement",
    },
    {
      id: "ev-transfer",
      name: "Asset Transferred",
      category: "settlement",
      description: `ERC-721 Token #${auction.tokenId} ownership marked transferred to ${auction.winner}.`,
      timestamp: "2027-01-01 21:01 UTC",
      actor: auction.winner,
      reference: `Token #${auction.tokenId}`,
    },
    {
      id: "ev-refund",
      name: "Deposit Refunded",
      category: "refund",
      description: `Mock deposit refund of ${auction.minDeposit} recorded for eligible non-winning bidder.`,
      timestamp: "2027-01-01 21:18 UTC",
      actor: "0x52cD...31eA",
      reference: "Mock Refund",
    },
  ];
}

function parseEthInput(value, label) {
  const trimmed = value.trim();
  if (!trimmed) {
    return { wei: null, error: `Enter a ${label.toLowerCase()}.` };
  }
  try {
    const wei = ethers.parseEther(trimmed);
    if (wei <= 0n) {
      return { wei: null, error: `${label} must be greater than zero.` };
    }
    return { wei, error: null };
  } catch {
    return {
      wei: null,
      error: "Enter a valid ETH amount with up to 18 decimal places.",
    };
  }
}

function AuctionDetailContent({ auction }) {
  const [phase, setPhase] = useState(auction.phase);
  const [selectedDocKey, setSelectedDocKey] = useState("photo");
  const [extraEvents, setExtraEvents] = useState([]);
  const [failedImageSrc, setFailedImageSrc] = useState(null);

  // COMMIT form state
  const [commitBidEth, setCommitBidEth] = useState(auction.startPriceEth);
  const [commitSecret, setCommitSecret] = useState("");
  const [commitSecretVisible, setCommitSecretVisible] = useState(false);
  const [commitDepositEth, setCommitDepositEth] = useState(auction.minDepositEth);
  const [commitFeedback, setCommitFeedback] = useState("");

  // REVEAL form state
  const [revealBidEth, setRevealBidEth] = useState(auction.startPriceEth);
  const [revealSecret, setRevealSecret] = useState("");
  const [revealSecretVisible, setRevealSecretVisible] = useState(false);
  const [revealFeedback, setRevealFeedback] = useState("");

  // ENDED / SETTLED mock actions
  const [settledSimulated, setSettledSimulated] = useState(false);
  const [refundWithdrawn, setRefundWithdrawn] = useState(false);

  const isTimedPhase = phase === "COMMIT" || phase === "REVEAL";
  const activeDeadline =
    phase === "COMMIT"
      ? auction.commitDeadline
      : phase === "REVEAL"
        ? auction.revealDeadline
        : null;
  const hasValidDeadline =
    isTimedPhase && Number.isSafeInteger(activeDeadline) && activeDeadline > 0;

  const [expiredDeadline, setExpiredDeadline] = useState(() =>
    hasValidDeadline && activeDeadline <= Math.floor(Date.now() / 1000)
      ? activeDeadline
      : null
  );

  useEffect(() => {
    if (!hasValidDeadline) return undefined;

    // Align expiry checks with whole seconds and focus/visibility events
    // so deadline expiry stays consistent with AuctionCard and CountdownTimer.
    let timeout;
    function checkExpiry() {
      const now = Math.floor(Date.now() / 1000);
      if (now >= activeDeadline) {
        setExpiredDeadline(activeDeadline);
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
    timeout = setTimeout(
      checkExpiry,
      now >= activeDeadline ? 0 : 1000 - (Date.now() % 1000)
    );
    window.addEventListener("focus", handleResume);
    document.addEventListener("visibilitychange", handleResume);

    return () => {
      clearTimeout(timeout);
      window.removeEventListener("focus", handleResume);
      document.removeEventListener("visibilitychange", handleResume);
    };
  }, [hasValidDeadline, activeDeadline]);

  const isDeadlineExpired = hasValidDeadline && expiredDeadline === activeDeadline;
  const showImage = Boolean(auction.image) && failedImageSrc !== auction.image;
  const imageAlt = auction.imageAlt || auction.title;

  const startingPriceWei = ethers.parseEther(auction.startPriceEth);
  const minDepositWei = ethers.parseEther(auction.minDepositEth);

  // Validate COMMIT inputs using contractService.js utilities
  const commitBidParsed = parseEthInput(commitBidEth, "Bid amount");
  const commitDepositParsed = parseEthInput(commitDepositEth, "Deposit amount");
  const commitBidValidation = commitBidParsed.error
    ? { valid: false, error: commitBidParsed.error }
    : validateBidAmount(commitBidParsed.wei, startingPriceWei);
  const commitDepositValidation = commitDepositParsed.error
    ? { valid: false, error: commitDepositParsed.error }
    : validateDepositAmount(commitDepositParsed.wei, minDepositWei);
  const commitSecretValidation = validateSecret(commitSecret);

  const commitAllValidation =
    commitBidParsed.wei !== null && commitDepositParsed.wei !== null
      ? validateBidInputs({
          bidAmountWei: commitBidParsed.wei,
          startingPriceWei,
          depositAmountWei: commitDepositParsed.wei,
          minDepositWei,
          secret: commitSecret,
          bidderAddress: PREVIEW_BIDDER,
        })
      : { valid: false, errors: {} };

  const liveCommitHash =
    commitBidValidation.valid && commitSecretValidation.valid
      ? computeBidCommitment(commitBidParsed.wei, commitSecret, PREVIEW_BIDDER)
      : "";

  // Validate REVEAL inputs using contractService.js utilities
  const revealBidParsed = parseEthInput(revealBidEth, "Bid amount");
  const revealBidValidation = revealBidParsed.error
    ? { valid: false, error: revealBidParsed.error }
    : validateBidAmount(revealBidParsed.wei, startingPriceWei);
  const revealSecretValidation = validateSecret(revealSecret);

  const revealPreviewHash =
    revealBidValidation.valid && revealSecretValidation.valid
      ? computeBidCommitment(revealBidParsed.wei, revealSecret, PREVIEW_BIDDER)
      : "";

  const docEntries = [
    { key: "photo", label: "Asset Photograph", required: true, data: auction.documents.photo },
    {
      key: "ownership",
      label: "Ownership Certificate",
      required: false,
      data: auction.documents.ownership,
    },
    {
      key: "inspection",
      label: "Inspection Report",
      required: false,
      data: auction.documents.inspection,
    },
  ];

  const activeDoc =
    docEntries.find((entry) => entry.key === selectedDocKey && entry.data) ||
    docEntries.find((entry) => entry.data) ||
    null;

  const timelineEvents = [...buildPhaseEvents(auction, phase), ...extraEvents];

  function handlePhaseChange(nextPhase) {
    setPhase(nextPhase);
    setExtraEvents([]);
    setCommitFeedback("");
    setRevealFeedback("");
    setSettledSimulated(false);
    setRefundWithdrawn(false);
  }

  function handleMockCommit(event) {
    event.preventDefault();
    if (isDeadlineExpired || !commitAllValidation.valid || !liveCommitHash) return;

    const shortHash = `${liveCommitHash.slice(0, 10)}...${liveCommitHash.slice(-6)}`;
    setCommitFeedback(
      `Simulated sealed commitment created (${shortHash}). Your bid amount and secret passphrase are kept hidden in this mock preview.`
    );
    setExtraEvents((prev) => [
      ...prev,
      {
        id: `ev-mock-commit-${prev.length + 1}`,
        name: "Bid Committed",
        category: "commit",
        description:
          "Simulated sealed bid commitment added. Bid amount and secret passphrase are not exposed.",
        timestamp: "Just now (Mock)",
        actor: "0x7099...79C8",
        reference: shortHash,
      },
    ]);
  }

  function handleMockReveal(event) {
    event.preventDefault();
    if (isDeadlineExpired || !revealPreviewHash) return;

    const shortHash = `${revealPreviewHash.slice(0, 10)}...${revealPreviewHash.slice(-6)}`;
    setRevealFeedback(
      `Local input validation passed and preview hash ${shortHash} was computed for ${revealBidEth.trim()} ETH. Commitment verification against an on-chain commit hash is not performed in this mock preview — matching passphrases are not yet verified.`
    );
    setExtraEvents((prev) => [
      ...prev,
      {
        id: `ev-mock-reveal-${prev.length + 1}`,
        name: "Reveal Hash Previewed",
        category: "reveal",
        description: `Local reveal inputs validated for ${revealBidEth.trim()} ETH (mock hash preview only — on-chain commitment verification not active).`,
        timestamp: "Just now (Mock)",
        actor: "0x7099...79C8",
        reference: shortHash,
      },
    ]);
  }

  function handleMockSettle() {
    setSettledSimulated(true);
    setExtraEvents((prev) => [
      ...prev,
      {
        id: `ev-mock-settle-${prev.length + 1}`,
        name: "Winner Selected",
        category: "settlement",
        description: `Simulated settlement triggered. Mock winner ${auction.winner} recorded at ${auction.winningBid}.`,
        timestamp: "Just now (Mock)",
        actor: "AuctionHouse (Mock)",
        reference: "Mock Settle Action",
      },
    ]);
  }

  function handleMockWithdrawRefund() {
    setRefundWithdrawn(true);
    setExtraEvents((prev) => [
      ...prev,
      {
        id: `ev-mock-refund-${prev.length + 1}`,
        name: "Deposit Refunded",
        category: "refund",
        description: `Simulated refund withdrawal of ${auction.refundableBalance} completed in UI preview.`,
        timestamp: "Just now (Mock)",
        actor: "0x7099...79C8",
        reference: "Mock Refund Action",
      },
    ]);
  }

  return (
    <div className="auction-detail-page">
      <header className="auction-topbar">
        <div className="auction-topbar__nav">
          <Link to="/" className="auction-back-link">
            ← Back to Explore Auctions
          </Link>
          <span className="mock-mode-pill">Mock UI Preview · No On-Chain Tx</span>
        </div>

        <div className="auction-topbar__heading">
          <div>
            <h1>
              {phase === "COMMIT"
                ? "Place Your Secret Bid"
                : phase === "REVEAL"
                  ? "Reveal Your Bid"
                  : phase === "ENDED"
                    ? "Auction Ended — Ready to Settle"
                    : phase === "SETTLED"
                      ? "Auction Settlement Summary"
                      : "Auction Under Dispute"}
            </h1>
            <p className="auction-topbar__lead">
              {phase === "COMMIT"
                ? "Submit a sealed cryptographic commitment during the commit window."
                : phase === "REVEAL"
                  ? "Validate your reveal inputs and preview the commitment hash before the reveal deadline."
                  : phase === "ENDED"
                    ? "Commit and reveal windows have closed. Trigger settlement or reclaim an eligible deposit."
                    : phase === "SETTLED"
                      ? "Review the simulated winner, settlement outcome, and non-winning deposit refund status."
                      : "Bidding and settlement controls are paused while this mock dispute is reviewed."}
            </p>
          </div>
          <PhaseBadge phase={phase} />
        </div>

        <div className="phase-demo-bar" role="region" aria-label="Mock auction phase switcher">
          <span className="phase-demo-bar__label">Preview auction phase (mock data):</span>
          <div className="phase-demo-bar__buttons" role="group" aria-label="Select mock phase">
            {PHASES.map((item) => (
              <button
                key={item}
                type="button"
                className="phase-demo-btn"
                aria-pressed={phase === item}
                onClick={() => handlePhaseChange(item)}
              >
                {item}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div className="auction-detail-grid">
        {/* Left Column: Asset Details, IPFS Document Previewer, Event Timeline */}
        <div className="auction-detail-col">
          <section className="panel asset-card" aria-labelledby="asset-title">
            <div className="asset-card__media">
              {showImage ? (
                <img
                  src={auction.image}
                  alt={imageAlt}
                  className="asset-card__img"
                  onError={() => setFailedImageSrc(auction.image)}
                />
              ) : (
                <div className="asset-card__img-fallback" role="img" aria-label={imageAlt}>
                  <span>Image unavailable</span>
                </div>
              )}
              <div className="asset-card__overlay">
                <PhaseBadge phase={phase} />
                <span className="asset-card__id-chip">Auction #{auction.id}</span>
              </div>
            </div>

            <div className="asset-card__body">
              <div>
                <h2 id="asset-title" className="asset-card__title">
                  {auction.title}
                </h2>
                <p className="asset-card__description">{auction.description}</p>
              </div>

              <div className="asset-timer-bar">
                {isTimedPhase ? (
                  hasValidDeadline ? (
                    isDeadlineExpired ? (
                      <div className="asset-timer-bar__expiry">
                        <span className="asset-timer-bar__expiry-label">
                          {phase === "COMMIT"
                            ? "Commit Window Remaining"
                            : "Reveal Window Remaining"}
                        </span>
                        <span className="asset-timer-bar__expired" role="status">
                          {phase === "COMMIT"
                            ? "Commit deadline expired"
                            : "Reveal deadline expired"}
                        </span>
                      </div>
                    ) : (
                      <CountdownTimer
                        deadline={activeDeadline}
                        label={
                          phase === "COMMIT"
                            ? "Commit Window Remaining"
                            : "Reveal Window Remaining"
                        }
                      />
                    )
                  ) : (
                    <span className="asset-timer-bar__status">Deadline unavailable</span>
                  )
                ) : (
                  <span className="asset-timer-bar__status">
                    {phase === "ENDED"
                      ? "Reveal deadline elapsed — awaiting mock settlement"
                      : phase === "SETTLED"
                        ? "Auction finalized (mock data)"
                        : "Timer paused during active mock dispute"}
                  </span>
                )}
                <PhaseBadge phase={phase} />
              </div>

              <dl className="asset-meta-list">
                <div className="asset-meta-item">
                  <dt>Auction ID</dt>
                  <dd className="mono">#{auction.id}</dd>
                </div>
                <div className="asset-meta-item">
                  <dt>ERC-721 Token ID</dt>
                  <dd className="mono">Token #{auction.tokenId}</dd>
                </div>
                <div className="asset-meta-item">
                  <dt>Seller Wallet</dt>
                  <dd className="mono">{auction.seller}</dd>
                </div>
                <div className="asset-meta-item">
                  <dt>Starting Price</dt>
                  <dd className="mono">{auction.startPrice}</dd>
                </div>
                <div className="asset-meta-item">
                  <dt>Minimum Deposit</dt>
                  <dd className="mono">{auction.minDeposit}</dd>
                </div>
                <div className="asset-meta-item">
                  <dt>IPFS Metadata CID</dt>
                  <dd className="mono" title={auction.fullCid}>
                    ipfs://{auction.cid}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="panel ipfs-docs" aria-labelledby="ipfs-docs-heading">
            <div className="ipfs-docs__header">
              <div>
                <h2 id="ipfs-docs-heading">IPFS Document Previewer</h2>
                <p className="ipfs-docs__sub">
                  Inspect seller-submitted asset documentation (mock IPFS previews).
                </p>
              </div>
              <span className="event-timeline__badge">Mock IPFS · Unverified</span>
            </div>

            <div className="ipfs-docs__grid">
              {docEntries.map((entry) => {
                const isMissing = !entry.data;
                const isSelected = activeDoc && activeDoc.key === entry.key;

                return (
                  <article
                    key={entry.key}
                    className={`ipfs-doc-card${isSelected ? " ipfs-doc-card--active" : ""}${isMissing ? " ipfs-doc-card--missing" : ""}`}
                  >
                    <div className="ipfs-doc-card__top">
                      <span className="ipfs-doc-card__tag">
                        {entry.required ? "Required" : "Optional"}
                      </span>
                      <span className="ipfs-doc-card__tag">
                        {isMissing ? "Unavailable" : "Mock File"}
                      </span>
                    </div>

                    <h3 className="ipfs-doc-card__title">{entry.label}</h3>

                    {isMissing ? (
                      <p className="ipfs-doc-card__note">
                        Not provided by seller for this auction. Optional documents are not required
                        to bid.
                      </p>
                    ) : (
                      <>
                        <span className="ipfs-doc-card__cid">{entry.data.cid}</span>
                        <p className="ipfs-doc-card__note">{entry.data.fileType}</p>
                      </>
                    )}

                    <button
                      type="button"
                      className="btn-secondary ipfs-doc-card__btn"
                      disabled={isMissing}
                      aria-pressed={Boolean(isSelected)}
                      onClick={() => setSelectedDocKey(entry.key)}
                    >
                      {isMissing
                        ? "Not Available"
                        : isSelected
                          ? "Viewing Preview"
                          : "Preview Mock Doc"}
                    </button>
                  </article>
                );
              })}
            </div>

            {activeDoc && activeDoc.data && (
              <div className="ipfs-preview-box" aria-live="polite">
                <div className="ipfs-preview-box__head">
                  <h3 className="ipfs-preview-box__title">Preview: {activeDoc.data.title}</h3>
                  <span className="ipfs-doc-card__cid">{activeDoc.data.cid}</span>
                </div>

                {activeDoc.key === "photo" ? (
                  showImage ? (
                    <img
                      src={auction.image}
                      alt={imageAlt}
                      className="ipfs-preview-box__media"
                      onError={() => setFailedImageSrc(auction.image)}
                    />
                  ) : (
                    <div className="asset-card__img-fallback ipfs-preview-box__media" role="img" aria-label={imageAlt}>
                      <span>Image unavailable</span>
                    </div>
                  )
                ) : (
                  <div className="ipfs-preview-box__doc">
                    <strong>{activeDoc.data.fileType}</strong>
                    <p style={{ margin: 0 }}>{activeDoc.data.summary}</p>
                    <span className="ipfs-doc-card__cid">
                      Metadata Anchor: ipfs://{auction.fullCid}
                    </span>
                  </div>
                )}

                <p className="ipfs-preview-box__disclaimer">
                  Simulated IPFS document preview for frontend layout demonstration. This document
                  has not been fetched from Pinata or cryptographically verified on-chain.
                </p>
              </div>
            )}
          </section>

          <EventTimeline events={timelineEvents} />
        </div>

        {/* Right Column: Phase-Aware Action Panel */}
        <aside className="auction-detail-col" aria-label="Auction actions">
          {phase === "COMMIT" && (
            <section className="panel action-panel" aria-labelledby="commit-panel-heading">
              <div className="action-panel__notice">
                <strong>Simulated UI Action:</strong> Committing here previews client-side
                commitment hashing and local state only. No blockchain transaction is sent.
              </div>

              <div className="action-panel__header">
                <div>
                  <h2 id="commit-panel-heading">Encrypted Bid Commitment</h2>
                  <p>Enter your bid value, secret passphrase, and collateral deposit.</p>
                </div>
                <PhaseBadge phase="COMMIT" />
              </div>

              <form className="action-form" onSubmit={handleMockCommit} noValidate>
                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="commit-bid-amount">Bid Amount</label>
                    <span className="action-field__hint">Min {auction.startPrice}</span>
                  </div>
                  <div className="input-with-unit">
                    <input
                      id="commit-bid-amount"
                      inputMode="decimal"
                      value={commitBidEth}
                      onChange={(e) => setCommitBidEth(e.target.value)}
                      aria-invalid={!commitBidValidation.valid}
                      aria-describedby={!commitBidValidation.valid ? "commit-bid-error" : undefined}
                    />
                    <span className="input-with-unit__unit">ETH</span>
                  </div>
                  {!commitBidValidation.valid && (
                    <p id="commit-bid-error" className="action-field__error" role="alert">
                      {commitBidValidation.error}
                    </p>
                  )}
                </div>

                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="commit-passphrase">Secret Passphrase</label>
                    <span className="action-field__hint">Required to reveal later</span>
                  </div>
                  <div className="secret-field">
                    <input
                      id="commit-passphrase"
                      type={commitSecretVisible ? "text" : "password"}
                      autoComplete="new-password"
                      spellCheck={false}
                      placeholder="Enter a strong private phrase or salt"
                      value={commitSecret}
                      onChange={(e) => setCommitSecret(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "11px 68px 11px 12px",
                        borderRadius: "8px",
                        border: "1px solid light-dark(#81aa94, #628c75)",
                        background: "var(--field)",
                        color: "var(--text)",
                        font: "inherit",
                      }}
                    />
                    <button
                      type="button"
                      aria-controls="commit-passphrase"
                      aria-label={commitSecretVisible ? "Hide passphrase" : "Show passphrase"}
                      onClick={() => setCommitSecretVisible((v) => !v)}
                    >
                      {commitSecretVisible ? "Hide" : "Show"}
                    </button>
                  </div>
                </div>

                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="commit-deposit-amount">Deposit Amount</label>
                    <span className="action-field__hint">
                      Minimum required: {auction.minDeposit}
                    </span>
                  </div>
                  <div className="input-with-unit">
                    <input
                      id="commit-deposit-amount"
                      inputMode="decimal"
                      value={commitDepositEth}
                      onChange={(e) => setCommitDepositEth(e.target.value)}
                      aria-invalid={!commitDepositValidation.valid}
                      aria-describedby={
                        !commitDepositValidation.valid ? "commit-deposit-error" : undefined
                      }
                    />
                    <span className="input-with-unit__unit">ETH</span>
                  </div>
                  {!commitDepositValidation.valid && (
                    <p id="commit-deposit-error" className="action-field__error" role="alert">
                      {commitDepositValidation.error}
                    </p>
                  )}
                </div>

                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="live-commitment-hash">Live Commitment Hash Preview</label>
                    <span className="action-field__hint">keccak256 via contractService</span>
                  </div>
                  <output
                    id="live-commitment-hash"
                    className="commitment-output"
                    htmlFor="commit-bid-amount commit-passphrase"
                  >
                    {liveCommitHash || "Enter a valid bid amount and passphrase to preview hash"}
                  </output>
                </div>

                <div className="callout-box">
                  Your bid is hidden from other participants until the reveal phase. Save your
                  secret passphrase safely — you will need it later.
                </div>

                {isDeadlineExpired && (
                  <div className="callout-box callout-box--expired" role="status">
                    Commit deadline expired. Sealed bids can no longer be submitted for this
                    auction.
                  </div>
                )}

                <button
                  type="submit"
                  className="btn-primary action-btn-full"
                  disabled={isDeadlineExpired || !commitAllValidation.valid || !liveCommitHash}
                >
                  {isDeadlineExpired ? "Commit Deadline Expired" : "Commit Sealed Bid (Mock)"}
                </button>

                {commitFeedback && (
                  <div className="callout-box callout-box--success" role="status">
                    {commitFeedback}
                  </div>
                )}
              </form>
            </section>
          )}

          {phase === "REVEAL" && (
            <section className="panel action-panel" aria-labelledby="reveal-panel-heading">
              <div className="action-panel__notice">
                <strong>Mock Input Validation &amp; Hash Preview:</strong> This form validates your
                inputs locally and generates the corresponding commitment hash preview only. Actual
                commitment verification against an on-chain commit hash will be implemented in a
                later issue.
              </div>

              <div className="action-panel__header">
                <div>
                  <h2 id="reveal-panel-heading">Reveal Input Validation &amp; Hash Preview</h2>
                  <p>
                    Enter your bid amount and secret passphrase to validate input format and preview
                    the resulting commitment hash.
                  </p>
                </div>
                <PhaseBadge phase="REVEAL" />
              </div>

              <form className="action-form" onSubmit={handleMockReveal} noValidate>
                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="reveal-bid-amount">Bid Amount</label>
                    <span className="action-field__hint">Min {auction.startPrice}</span>
                  </div>
                  <div className="input-with-unit">
                    <input
                      id="reveal-bid-amount"
                      inputMode="decimal"
                      value={revealBidEth}
                      onChange={(e) => setRevealBidEth(e.target.value)}
                      aria-invalid={!revealBidValidation.valid}
                      aria-describedby={!revealBidValidation.valid ? "reveal-bid-error" : undefined}
                    />
                    <span className="input-with-unit__unit">ETH</span>
                  </div>
                  {!revealBidValidation.valid && (
                    <p id="reveal-bid-error" className="action-field__error" role="alert">
                      {revealBidValidation.error}
                    </p>
                  )}
                </div>

                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="reveal-passphrase">Secret Passphrase</label>
                    <span className="action-field__hint">Must match commit salt on-chain</span>
                  </div>
                  <div className="secret-field">
                    <input
                      id="reveal-passphrase"
                      type={revealSecretVisible ? "text" : "password"}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="Enter the passphrase used to commit"
                      value={revealSecret}
                      onChange={(e) => setRevealSecret(e.target.value)}
                      style={{
                        width: "100%",
                        padding: "11px 68px 11px 12px",
                        borderRadius: "8px",
                        border: "1px solid light-dark(#81aa94, #628c75)",
                        background: "var(--field)",
                        color: "var(--text)",
                        font: "inherit",
                      }}
                    />
                    <button
                      type="button"
                      aria-controls="reveal-passphrase"
                      aria-label={revealSecretVisible ? "Hide passphrase" : "Show passphrase"}
                      onClick={() => setRevealSecretVisible((v) => !v)}
                    >
                      {revealSecretVisible ? "Hide" : "Show"}
                    </button>
                  </div>
                </div>

                <div className="action-field">
                  <div className="action-field__label-row">
                    <label htmlFor="reveal-hash-preview">Computed Commitment Hash (Unverified)</label>
                    <span className="action-field__hint">Local preview only</span>
                  </div>
                  <output
                    id="reveal-hash-preview"
                    className="commitment-output"
                    htmlFor="reveal-bid-amount reveal-passphrase"
                  >
                    {revealPreviewHash || "Enter your committed bid amount and secret passphrase"}
                  </output>
                </div>

                <div className="callout-box callout-box--warning">
                  Unrevealed commitments forfeit their escrowed collateral deposit after the reveal
                  window closes. On-chain hash matching is not active in this mock preview.
                </div>

                {isDeadlineExpired && (
                  <div className="callout-box callout-box--expired" role="status">
                    Reveal deadline expired. Bid reveals can no longer be submitted for this
                    auction.
                  </div>
                )}

                <button
                  type="submit"
                  className="btn-primary action-btn-full"
                  disabled={isDeadlineExpired || !revealPreviewHash}
                >
                  {isDeadlineExpired
                    ? "Reveal Deadline Expired"
                    : "Validate & Preview Reveal Hash (Mock)"}
                </button>

                {revealFeedback && (
                  <div className="callout-box callout-box--warning" role="status">
                    {revealFeedback}
                  </div>
                )}
              </form>
            </section>
          )}

          {phase === "ENDED" && (
            <section className="panel action-panel" aria-labelledby="ended-panel-heading">
              <div className="action-panel__notice">
                <strong>Simulated UI Action:</strong> Settlement and refund buttons below
                demonstrate the post-reveal workflow using mock balances only.
              </div>

              <div className="action-panel__header">
                <div>
                  <h2 id="ended-panel-heading">Settlement &amp; Refund Actions</h2>
                  <p>
                    The reveal phase has ended. Finalize the auction or withdraw an eligible mock
                    deposit.
                  </p>
                </div>
                <PhaseBadge phase="ENDED" />
              </div>

              <div className="kv-rows">
                <div className="kv-row">
                  <span className="kv-row__label">Auction Status</span>
                  <span className="kv-row__value">
                    {settledSimulated ? "Settlement Triggered (Mock)" : "Ready to Settle"}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Highest Mock Revealed Bid</span>
                  <span className="kv-row__value">{auction.winningBid}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Mock Refundable Balance</span>
                  <span className="kv-row__value">
                    {refundWithdrawn ? "0.00 ETH" : auction.refundableBalance}
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="btn-primary action-btn-full"
                disabled={settledSimulated}
                onClick={handleMockSettle}
              >
                {settledSimulated ? "Auction Settled (Mock)" : "Settle Auction (Mock)"}
              </button>

              <hr className="action-divider" />

              <div className="callout-box">
                Non-winning bidders who revealed a valid commitment before the deadline can reclaim
                their escrowed deposit.
              </div>

              <button
                type="button"
                className="btn-secondary action-btn-full"
                disabled={refundWithdrawn}
                onClick={handleMockWithdrawRefund}
              >
                {refundWithdrawn
                  ? "Refund Withdrawn (Mock)"
                  : `Withdraw Refund (${auction.refundableBalance} · Mock)`}
              </button>

              {(settledSimulated || refundWithdrawn) && (
                <div className="callout-box callout-box--success" role="status">
                  {refundWithdrawn
                    ? `Mock refund of ${auction.refundableBalance} marked withdrawn in UI preview.`
                    : "Mock settlement recorded locally. Switch to the SETTLED phase to view the finalized summary."}
                </div>
              )}
            </section>
          )}

          {phase === "SETTLED" && (
            <section className="panel action-panel" aria-labelledby="settled-panel-heading">
              <div className="action-panel__notice">
                <strong>Simulated Result:</strong> Winner, payout, and refund status below use mock
                data and do not represent on-chain settlement.
              </div>

              <div className="action-panel__header">
                <div>
                  <h2 id="settled-panel-heading">Auction Result — Winner Announced</h2>
                  <p>Finalized outcome and non-winning bidder deposit settlement.</p>
                </div>
                <PhaseBadge phase="SETTLED" />
              </div>

              <div className="result-grid">
                <div className="result-tile">
                  <span className="result-tile__label">Winning Bidder</span>
                  <span className="result-tile__value">{auction.winner}</span>
                </div>
                <div className="result-tile">
                  <span className="result-tile__label">Winning Bid Amount</span>
                  <span className="result-tile__value">{auction.winningBid}</span>
                </div>
              </div>

              <div className="kv-rows">
                <div className="kv-row">
                  <span className="kv-row__label">Settlement Status</span>
                  <span className="kv-row__value">Finalized (Mock)</span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">NFT Transfer</span>
                  <span className="kv-row__value">
                    Token #{auction.tokenId} → {auction.winner}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Mock Refundable Deposit</span>
                  <span className="kv-row__value">
                    {refundWithdrawn ? "0.00 ETH (Claimed)" : auction.refundableBalance}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Refund Eligibility</span>
                  <span className="kv-row__value">
                    {refundWithdrawn ? "Claimed (Mock)" : "Eligible (Valid Non-Winner)"}
                  </span>
                </div>
              </div>

              <div className="callout-box">
                Only non-winning bidders who revealed a valid commitment before the deadline can
                reclaim their deposit. Unrevealed commitments forfeit collateral per auction rules.
              </div>

              <button
                type="button"
                className="btn-secondary action-btn-full"
                disabled={refundWithdrawn}
                onClick={handleMockWithdrawRefund}
              >
                {refundWithdrawn
                  ? "Refund Withdrawn (Mock)"
                  : `Withdraw Refund (${auction.refundableBalance} · Mock)`}
              </button>

              {refundWithdrawn && (
                <div className="callout-box callout-box--success" role="status">
                  Simulated refund of {auction.refundableBalance} recorded in the mock event
                  timeline.
                </div>
              )}
            </section>
          )}

          {phase === "DISPUTED" && (
            <section className="panel action-panel" aria-labelledby="disputed-panel-heading">
              <div className="action-panel__notice">
                <strong>Simulated Dispute State:</strong> Normal bidding, reveal, and settlement
                actions are disabled while this mock dispute is open.
              </div>

              <div className="action-panel__header">
                <div>
                  <h2 id="disputed-panel-heading">Dispute Active — Actions Paused</h2>
                  <p>Escrowed funds and NFT transfer are frozen pending DAO arbitration.</p>
                </div>
                <PhaseBadge phase="DISPUTED" />
              </div>

              <div className="callout-box callout-box--dispute">
                <strong>{auction.dispute.id}:</strong> {auction.dispute.reason}
              </div>

              <div className="kv-rows">
                <div className="kv-row">
                  <span className="kv-row__label">Dispute Status</span>
                  <span className="kv-row__value">{auction.dispute.status}</span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Escrow State</span>
                  <span className="kv-row__value">Frozen (Mock)</span>
                </div>
                <div className="kv-row">
                  <span className="kv-row__label">Bidding &amp; Settlement</span>
                  <span className="kv-row__value">Disabled</span>
                </div>
              </div>

              <Link to="/disputes" className="btn-secondary action-btn-full">
                View Disputes Queue
              </Link>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}

function LiveAuctionDetail({ id }) {
  const [auction, setAuction] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [failedImage, setFailedImage] = useState(false);

  const config = useMemo(() => readBlockchainConfig(import.meta.env), []);
  const ipfsClient = useMemo(
    () => (config.ok ? createIpfsMetadataClient({ gateway: config.ipfsGateway }) : null),
    [config]
  );

  useEffect(() => {
    let active = true;
    let provider;

    async function load() {
      if (!config.ok) {
        if (active) {
          setError(config.error);
          setLoading(false);
        }
        return;
      }
      if (!/^\d+$/.test(String(id ?? ""))) {
        if (active) {
          setError(`Invalid live auction ID: ${id || "unknown"}.`);
          setLoading(false);
        }
        return;
      }

      setLoading(true);
      setError(null);
      try {
        const result = await createReadOnlyAuctionContract(config);
        provider = result.provider;
        const record = await fetchSingleLiveAuction(result.contract, ipfsClient, BigInt(id));
        if (active) {
          setAuction(record);
        }
      } catch (err) {
        if (active) {
          setError(err?.message || "Failed to load live auction details.");
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    load();
    return () => {
      active = false;
      provider?.destroy();
    };
  }, [config, ipfsClient, id]);

  if (loading) {
    return (
      <section className="panel invalid-auction" role="status">
        <h1>Loading live auction #{id}...</h1>
        <p>Reading on-chain data from AuctionHouse.</p>
      </section>
    );
  }

  if (error || !auction) {
    return (
      <section className="panel invalid-auction" role="alert">
        <h1>Live Auction Unavailable</h1>
        <p>{error || `No on-chain auction found for ID ${id}.`}</p>
        <div className="invalid-auction__links">
          <Link to="/" className="btn-primary">
            Back to Explore Auctions
          </Link>
        </div>
      </section>
    );
  }

  const deadline =
    auction.phase === "COMMIT"
      ? auction.commitDeadline
      : auction.phase === "REVEAL"
        ? auction.revealDeadline
        : 0;

  return (
    <section className="panel" aria-labelledby="live-auction-heading">
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "12px", marginBottom: "16px" }}>
        <div>
          <p style={{ margin: "0 0 6px", color: "var(--muted)", fontSize: "0.875rem" }}>
            Read-only live auction preview (bidding actions coming in later issues)
          </p>
          <h1 id="live-auction-heading" style={{ margin: 0 }}>{auction.title}</h1>
        </div>
        <PhaseBadge phase={auction.phase} />
      </div>

      {auction.image && !failedImage ? (
        <img
          src={auction.image}
          alt={auction.imageAlt}
          style={{ width: "100%", maxHeight: "360px", objectFit: "cover", borderRadius: "10px", marginBottom: "16px" }}
          onError={() => setFailedImage(true)}
        />
      ) : null}

      {auction.description ? <p>{auction.description}</p> : null}

      <dl className="auction-card-meta" style={{ maxWidth: "560px" }}>
        <div className="auction-card-row"><dt>Auction ID</dt><dd>#{auction.auctionId}</dd></div>
        <div className="auction-card-row"><dt>NFT Token ID</dt><dd>#{auction.tokenId}</dd></div>
        <div className="auction-card-row"><dt>Seller</dt><dd className="auction-card-mono">{auction.seller}</dd></div>
        <div className="auction-card-row"><dt>Metadata CID</dt><dd className="auction-card-mono">{auction.metadataCID}</dd></div>
        <div className="auction-card-row"><dt>Starting Price</dt><dd>{auction.startPrice}</dd></div>
        <div className="auction-card-row"><dt>Minimum Deposit</dt><dd>{auction.minDeposit}</dd></div>
        <div className="auction-card-row"><dt>Contract Status</dt><dd>{auction.status}</dd></div>
      </dl>

      {deadline > 0 && !auction.isDisputed ? (
        <div style={{ marginTop: "16px" }}>
          <CountdownTimer
            deadline={deadline}
            label={auction.phase === "COMMIT" ? "Commit ends in" : "Reveal ends in"}
          />
        </div>
      ) : null}

      <div style={{ marginTop: "20px" }}>
        <Link to="/" className="btn-secondary">
          Back to Explore Auctions
        </Link>
      </div>
    </section>
  );
}

export default function AuctionDetailPage() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();

  if (searchParams.get("live") === "1") {
    return <LiveAuctionDetail key={`live-${id}`} id={id} />;
  }

  const numericId = Number(id);
  const auction =
    Number.isInteger(numericId) && numericId > 0 ? MOCK_AUCTION_DETAILS[numericId] : null;

  if (!auction) {
    return (
      <section className="panel invalid-auction" aria-labelledby="invalid-auction-heading">
        <h1 id="invalid-auction-heading" style={{ margin: 0, fontSize: "1.6rem" }}>
          Auction Not Found
        </h1>
        <p>
          No mock auction matches ID <code>{id || "unknown"}</code>. Return to the marketplace or
          select one of the available mock auctions below.
        </p>
        <div className="invalid-auction__links">
          <Link to="/" className="btn-primary">
            Back to Explore Auctions
          </Link>
          {Object.values(MOCK_AUCTION_DETAILS).map((item) => (
            <Link key={item.id} to={`/auction/${item.id}`} className="btn-secondary">
              #{item.id} · {item.phase}
            </Link>
          ))}
        </div>
      </section>
    );
  }

  return <AuctionDetailContent key={auction.id} auction={auction} />;
}
