import { ethers } from "ethers";
import {
  getAuctionDetails,
  getAuctionPhase,
  getAuctionSummaries,
} from "./contractService.js";

export const AUCTION_STATUS_DISPUTED = 3n;

// Minimal read-only ABI for AuctionHouse indexing (no wallet connection required).
export const AUCTION_HOUSE_READ_ABI = [
  "function getAuctionCount() view returns (uint256)",
  "function getPhase(uint256 auctionId) view returns (uint8)",
  "function auctions(uint256 auctionId) view returns (uint256 auctionId, address seller, address nftAddress, uint256 tokenId, string metadataCID, uint256 startingPrice, uint256 minDeposit, uint256 commitDeadline, uint256 revealDeadline, address highestBidder, uint256 highestBid, uint8 status)",
  "event AuctionCreated(uint256 indexed auctionId, address indexed seller, address indexed nftAddress, uint256 tokenId, uint256 startingPrice, uint256 commitDeadline, uint256 revealDeadline, string metadataCID)",
];

/**
 * Validate VITE_RPC_URL, VITE_CONTRACT_ADDRESS, and VITE_CHAIN_ID configuration.
 */
export function readBlockchainConfig(env = {}) {
  const rpcUrl = typeof env.VITE_RPC_URL === "string" ? env.VITE_RPC_URL.trim() : "";
  const contractAddress =
    typeof env.VITE_CONTRACT_ADDRESS === "string" ? env.VITE_CONTRACT_ADDRESS.trim() : "";
  const chainIdRaw =
    env.VITE_CHAIN_ID !== undefined && env.VITE_CHAIN_ID !== null
      ? String(env.VITE_CHAIN_ID).trim()
      : "";

  if (!rpcUrl || !/^https?:\/\//i.test(rpcUrl)) {
    return {
      ok: false,
      error: "Missing or invalid VITE_RPC_URL configuration.",
    };
  }

  if (!ethers.isAddress(contractAddress) || contractAddress === ethers.ZeroAddress) {
    return {
      ok: false,
      error: "Missing or invalid VITE_CONTRACT_ADDRESS configuration.",
    };
  }

  if (!/^\d+$/.test(chainIdRaw)) {
    return {
      ok: false,
      error: "Missing or invalid VITE_CHAIN_ID configuration.",
    };
  }

  const chainId = BigInt(chainIdRaw);
  if (chainId <= 0n) {
    return {
      ok: false,
      error: "VITE_CHAIN_ID must be a positive chain ID.",
    };
  }

  return {
    ok: true,
    rpcUrl,
    contractAddress: ethers.getAddress(contractAddress),
    chainId,
    ipfsGateway:
      typeof env.VITE_IPFS_GATEWAY === "string" && env.VITE_IPFS_GATEWAY.trim()
        ? env.VITE_IPFS_GATEWAY.trim()
        : undefined,
  };
}

/**
 * Format an Ethereum address for compact card display.
 */
export function shortenAddress(address) {
  if (typeof address !== "string" || !address) return "";
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

/**
 * Convert an on-chain auction summary into a UI-ready card record without losing Wei precision.
 */
export function formatAuctionRecord(raw, metadataResult = null) {
  const auctionId = BigInt(raw.auctionId);
  const tokenId = BigInt(raw.tokenId);
  const startingPriceWei = BigInt(raw.startingPrice);
  const minDepositWei = BigInt(raw.minDeposit);
  const commitDeadlineBig = BigInt(raw.commitDeadline);
  const revealDeadlineBig = BigInt(raw.revealDeadline);
  const status = BigInt(raw.status);
  const phase = String(raw.phase ?? "").trim().toUpperCase();
  const isDisputed = status === AUCTION_STATUS_DISPUTED;

  const commitDeadline =
    commitDeadlineBig <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(commitDeadlineBig)
      : 0;
  const revealDeadline =
    revealDeadlineBig <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(revealDeadlineBig)
      : 0;

  const metadata = metadataResult?.metadata ?? null;
  const title = metadata?.name || `Auction #${auctionId.toString()}`;
  const displayPhase = isDisputed ? "DISPUTED" : phase;

  return {
    id: auctionId.toString(),
    auctionId: auctionId.toString(),
    tokenId: tokenId.toString(),
    title,
    description: metadata?.description ?? "",
    image: metadata?.image ?? null,
    imageAlt: title,
    certificate: metadata?.certificate ?? null,
    inspectionReport: metadata?.inspectionReport ?? null,
    metadataError: metadataResult?.error ?? null,
    seller: raw.seller,
    shortSeller: shortenAddress(raw.seller),
    nftAddress: raw.nftAddress,
    cid: raw.metadataCID,
    metadataCID: raw.metadataCID,
    startingPriceWei: startingPriceWei.toString(),
    minDepositWei: minDepositWei.toString(),
    startPrice: `${ethers.formatEther(startingPriceWei)} ETH`,
    minDeposit: `${ethers.formatEther(minDepositWei)} ETH`,
    commitDeadline,
    revealDeadline,
    phase: displayPhase,
    contractPhase: phase,
    status: status.toString(),
    isDisputed,
    isLive: true,
    highestBidder: raw.highestBidder,
    highestBidWei: raw.highestBid !== undefined ? BigInt(raw.highestBid).toString() : "0",
  };
}

/**
 * Deduplicate and merge auction records keyed by on-chain auctionId (ascending ID order).
 */
export function mergeAuctionRecords(existing, incoming) {
  const byId = new Map();
  for (const item of existing) {
    byId.set(String(item.auctionId), item);
  }
  for (const item of incoming) {
    const key = String(item.auctionId);
    const prev = byId.get(key);
    // Preserve already-loaded metadata if an incremental refresh passes null metadata.
    if (prev && !item.image && prev.image && item.metadataCID === prev.metadataCID) {
      byId.set(key, {
        ...item,
        title: item.metadataError ? prev.title : item.title,
        description: item.description || prev.description,
        image: prev.image,
        imageAlt: prev.imageAlt,
        certificate: item.certificate ?? prev.certificate,
        inspectionReport: item.inspectionReport ?? prev.inspectionReport,
        metadataError: prev.metadataError ? item.metadataError : null,
      });
    } else {
      byId.set(key, item);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const idA = BigInt(a.auctionId);
    const idB = BigInt(b.auctionId);
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

/**
 * Filter live auction records by phase tab without confusing contract phase and status.
 */
export function filterAuctionsByPhase(auctions, filter) {
  const normalized = String(filter ?? "ALL").trim().toUpperCase();
  if (normalized === "ALL") return auctions;
  if (normalized === "DISPUTED") {
    return auctions.filter((auction) => auction.isDisputed === true || auction.status === "3");
  }
  return auctions.filter(
    (auction) => !auction.isDisputed && String(auction.contractPhase ?? auction.phase).toUpperCase() === normalized
  );
}

/**
 * Create a read-only Ethers v6 provider + contract and verify expected chain ID.
 */
export async function createReadOnlyAuctionContract(config) {
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const network = await provider.getNetwork();
  if (BigInt(network.chainId) !== BigInt(config.chainId)) {
    throw new Error(
      `Network mismatch: expected chain ID ${config.chainId.toString()}, got ${network.chainId.toString()}.`
    );
  }
  const contract = new ethers.Contract(config.contractAddress, AUCTION_HOUSE_READ_ABI, provider);
  return { provider, contract };
}

/**
 * Fetch a bounded page of live auctions reusing contractService.getAuctionSummaries().
 */
export async function fetchAuctionPage(contract, ipfsClient, { offset = 0n, limit = 6n } = {}) {
  const page = await getAuctionSummaries(contract, { offset, limit });
  const records = await Promise.all(
    page.auctions.map(async (raw) => {
      const metadataResult = ipfsClient
        ? await ipfsClient.fetchMetadata(raw.metadataCID)
        : null;
      return formatAuctionRecord(raw, metadataResult);
    })
  );
  return {
    total: page.total,
    nextOffset: page.nextOffset,
    auctions: records,
  };
}

/**
 * Fetch a single live auction by exact on-chain auctionId.
 */
export async function fetchSingleLiveAuction(contract, ipfsClient, auctionId) {
  const [details, phase] = await Promise.all([
    getAuctionDetails(contract, auctionId),
    getAuctionPhase(contract, auctionId),
  ]);
  const metadataResult = ipfsClient
    ? await ipfsClient.fetchMetadata(details.metadataCID)
    : null;
  return formatAuctionRecord({ ...details, phase }, metadataResult);
}
