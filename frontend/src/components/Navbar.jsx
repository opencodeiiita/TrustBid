import { useState } from 'react';
import { NavLink, Link } from 'react-router-dom';
import './Navbar.css';

const NAV_ITEMS = [
  { label: 'Explore', to: '/' },
  { label: 'Create Auction', to: '/create' },
  { label: 'Auction Detail', to: '/auction/1' },
  { label: 'My Bids', to: '/my-bids' },
  { label: 'Dispute DAO', to: '/disputes' },
];

export default function Navbar() {
  const [menuOpen, setMenuOpen] = useState(false);

  const handleWalletClick = () => {
    console.log('Connect MetaMask clicked');
    setMenuOpen(false);
  };

  return (
    <header className="navbar">
      <div className="navbar-container">
        <Link to="/" className="navbar-brand" onClick={() => setMenuOpen(false)}>
          TrustBid
        </Link>

        <nav className="navbar-links" aria-label="Primary Navigation">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="desktop-wallet">
          <button type="button" className="wallet-btn" onClick={handleWalletClick}>
            Connect MetaMask
          </button>
        </div>

        <button
          type="button"
          className="menu-toggle"
          aria-label="Toggle navigation menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((prev) => !prev)}
        >
          {menuOpen ? '✕' : '☰'}
        </button>
      </div>

      {menuOpen && (
        <nav className="mobile-menu" aria-label="Mobile Navigation">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/'}
              className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}
              onClick={() => setMenuOpen(false)}
            >
              {item.label}
            </NavLink>
          ))}
          <button type="button" className="wallet-btn" onClick={handleWalletClick}>
            Connect MetaMask
          </button>
        </nav>
      )}
    </header>
  );
}
