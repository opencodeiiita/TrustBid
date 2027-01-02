import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import AuctionCard from "../components/AuctionCard";
import {
  createReadOnlyAuctionContract,
  fetchAuctionPage,
  filterAuctionsByPhase,
  mergeAuctionRecords,
  readBlockchainConfig,
} from "../services/auctionIndexerService";
import { createIpfsMetadataClient } from "../services/ipfsService";
import "./HomePage.css";

const PHASE_FILTERS = ["ALL", "COMMIT", "REVEAL", "ENDED", "SETTLED", "DISPUTED"];
const PAGE_SIZE = 6n;
const POLL_INTERVAL_MS = 15000;

function formatPhaseLabel(phase) {
  return phase.charAt(0) + phase.slice(1).toLowerCase();
}

/**
 * Live Explore Auctions Dashboard (read-only on-chain indexing without MetaMask required).
 */
export default function HomePage() {
  const config = useMemo(() => readBlockchainConfig(import.meta.env), []);
  const ipfsClient = useMemo(
    () => (config.ok ? createIpfsMetadataClient({ gateway: config.ipfsGateway }) : null),
    [config]
  );

  const [filter, setFilter] = useState("ALL");
  const [auctions, setAuctions] = useState([]);
  const [totalCount, setTotalCount] = useState(0n);
  const [nextOffset, setNextOffset] = useState(null);
  const [loading, setLoading] = useState(config.ok);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(config.ok ? null : config.error);

  const allFilterRef = useRef(null);
  const contractRef = useRef(null);
  const providerRef = useRef(null);
  const mountedRef = useRef(true);
  const loadedCountRef = useRef(0n);

  const fetchInitialPage = useCallback(async () => {
    const { provider, contract } = await createReadOnlyAuctionContract(config);
    if (!mountedRef.current) {
      provider.destroy();
      return;
    }
    if (providerRef.current) {
      providerRef.current.destroy();
    }
    providerRef.current = provider;
    contractRef.current = contract;

    const page = await fetchAuctionPage(contract, ipfsClient, {
      offset: 0n,
      limit: PAGE_SIZE,
    });
    if (!mountedRef.current) return;

    setTotalCount(page.total);
    setNextOffset(page.nextOffset);
    loadedCountRef.current = BigInt(page.auctions.length);
    setAuctions(mergeAuctionRecords([], page.auctions));
    setError(null);
  }, [config, ipfsClient]);

  const handleRetry = useCallback(async () => {
    if (!config.ok) return;
    setLoading(true);
    setError(null);
    try {
      await fetchInitialPage();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err?.message || "Failed to load auctions from the blockchain.");
      setAuctions([]);
      setTotalCount(0n);
      setNextOffset(null);
      loadedCountRef.current = 0n;
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [config.ok, fetchInitialPage]);

  const refreshLoaded = useCallback(async () => {
    const contract = contractRef.current;
    if (!contract || !mountedRef.current) return;

    try {
      const currentLoaded = loadedCountRef.current;
      const limit = currentLoaded > PAGE_SIZE ? currentLoaded : PAGE_SIZE;
      const page = await fetchAuctionPage(contract, ipfsClient, {
        offset: 0n,
        limit,
      });
      if (!mountedRef.current) return;

      setTotalCount(page.total);
      setNextOffset(page.nextOffset);
      loadedCountRef.current = BigInt(page.auctions.length);
      setAuctions((prev) => mergeAuctionRecords(prev, page.auctions));
    } catch {
      // Keep the existing rendered state during background polling failures.
    }
  }, [ipfsClient]);

  const handleLoadMore = useCallback(async () => {
    const contract = contractRef.current;
    if (!contract || nextOffset === null || loadingMore) return;

    setLoadingMore(true);
    try {
      const page = await fetchAuctionPage(contract, ipfsClient, {
        offset: nextOffset,
        limit: PAGE_SIZE,
      });
      if (!mountedRef.current) return;

      setTotalCount(page.total);
      setNextOffset(page.nextOffset);
      setAuctions((prev) => {
        const merged = mergeAuctionRecords(prev, page.auctions);
        loadedCountRef.current = BigInt(merged.length);
        return merged;
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err?.message || "Failed to load additional auctions.");
    } finally {
      if (mountedRef.current) {
        setLoadingMore(false);
      }
    }
  }, [ipfsClient, nextOffset, loadingMore]);

  useEffect(() => {
    if (!config.ok) return undefined;
    mountedRef.current = true;

    let cancelled = false;
    (async () => {
      try {
        await fetchInitialPage();
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        setError(err?.message || "Failed to load auctions from the blockchain.");
        setAuctions([]);
        setTotalCount(0n);
        setNextOffset(null);
        loadedCountRef.current = 0n;
      } finally {
        if (!cancelled && mountedRef.current) {
          setLoading(false);
        }
      }
    })();

    const interval = setInterval(() => {
      refreshLoaded();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearInterval(interval);
      if (providerRef.current) {
        providerRef.current.destroy();
        providerRef.current = null;
      }
      contractRef.current = null;
    };
  }, [config.ok, fetchInitialPage, refreshLoaded]);

  function handleResetFilter() {
    setFilter("ALL");
    allFilterRef.current?.focus();
  }

  const filtered = useMemo(
    () => filterAuctionsByPhase(auctions, filter),
    [auctions, filter]
  );

  const hasMorePages = nextOffset !== null;
  const filterLabel = formatPhaseLabel(filter);
  const announcement = loading
    ? "Loading live auctions"
    : error
      ? `Error: ${error}`
      : auctions.length === 0
        ? "No on-chain auctions found"
        : filtered.length === 0
          ? hasMorePages
            ? `No loaded auctions match ${filterLabel} phase yet`
            : `No auctions found for ${filterLabel} phase`
          : `Showing ${filtered.length} ${filtered.length === 1 ? "auction" : "auctions"} for ${filterLabel}`;

  return (
    <section className="explore-page" aria-labelledby="explore-heading">
      <div className="explore-header">
        <div className="explore-header-copy">
          <h1 id="explore-heading">Explore Auctions</h1>
          <p className="explore-subtitle">
            Live sealed-bid auctions indexed directly from the AuctionHouse contract.
          </p>
        </div>
        <Link to="/create" className="btn-primary explore-create-link">
          + Create Auction
        </Link>
      </div>

      <div className="explore-filters" role="group" aria-label="Auction phase">
        {PHASE_FILTERS.map((tab) => (
          <button
            key={tab}
            ref={tab === "ALL" ? allFilterRef : undefined}
            type="button"
            className="btn-secondary explore-filter-btn"
            aria-pressed={filter === tab}
            onClick={() => setFilter(tab)}
          >
            {formatPhaseLabel(tab)}
          </button>
        ))}
      </div>

      <p className="explore-sr-only" aria-live="polite">
        {announcement}
      </p>

      <div className="explore-grid">
        {loading ? (
          <div className="explore-empty" role="status">
            <h2>Loading auctions...</h2>
            <p>Fetching live auction records from the blockchain.</p>
          </div>
        ) : error ? (
          <div className="explore-empty explore-error" role="alert">
            <h2>Unable to load live auctions</h2>
            <p>{error}</p>
            {config.ok && (
              <button
                type="button"
                className="btn-secondary explore-reset-btn"
                onClick={handleRetry}
              >
                Retry
              </button>
            )}
          </div>
        ) : auctions.length === 0 ? (
          <div className="explore-empty">
            <h2>No auctions found on-chain</h2>
            <p>Create the first sealed-bid auction to see it listed here automatically.</p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="explore-empty">
            <h2>No auctions found</h2>
            <p>
              {hasMorePages
                ? `None of the ${auctions.length} loaded auctions (out of ${totalCount.toString()}) are in the ${filterLabel} phase. Load more auctions to check the rest.`
                : `There are no auctions in the ${filterLabel} phase right now.`}
            </p>
            <div className="explore-empty-actions">
              {hasMorePages && (
                <button
                  type="button"
                  className="btn-primary explore-reset-btn"
                  disabled={loadingMore}
                  onClick={handleLoadMore}
                >
                  {loadingMore ? "Loading..." : "Load more auctions"}
                </button>
              )}
              <button
                type="button"
                className="btn-secondary explore-reset-btn"
                onClick={handleResetFilter}
              >
                Show all auctions
              </button>
            </div>
          </div>
        ) : (
          filtered.map((auction) => (
            <AuctionCard
              key={auction.id}
              auction={auction}
              onDeadlineExpired={refreshLoaded}
            />
          ))
        )}
      </div>

      {!loading && !error && hasMorePages && filtered.length > 0 && (
        <div className="explore-pagination">
          <p className="explore-pagination-info">
            Loaded {auctions.length} of {totalCount.toString()} on-chain auctions
          </p>
          <button
            type="button"
            className="btn-secondary explore-load-more-btn"
            disabled={loadingMore}
            onClick={handleLoadMore}
          >
            {loadingMore ? "Loading..." : "Load more auctions"}
          </button>
        </div>
      )}
    </section>
  );
}
