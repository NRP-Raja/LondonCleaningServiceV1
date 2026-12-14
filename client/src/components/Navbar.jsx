import { useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { LogOut, Menu, ShieldCheck, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import AccountSecurityModal from './AccountSecurityModal.jsx';
import NotificationBell from './NotificationBell.jsx';
import { getDashboardPathForRole } from './ProtectedRoute.jsx';

export default function Navbar() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);

  async function handleLogout() {
    setMobileOpen(false);
    setSecurityOpen(false);
    await logout();
    navigate('/login');
  }

  const navItems = [];
  if (!user || user.role === 'customer') {
    navItems.push(
      { to: '/', label: 'Home', end: true },
      { to: '/book', label: 'Book a Clean' }
    );
  }
  if (!user) {
    navItems.push({ to: '/guest-lookup', label: 'Track Booking' });
  }
  if (user?.role === 'customer') {
    navItems.push(
      { to: '/customer', label: 'My Bookings' },
      { to: '/guest-lookup', label: 'Guest Lookup' }
    );
  }
  if (user?.role === 'cleaner') {
    navItems.push({ to: '/cleaner', label: 'Cleaner Portal' });
  }
  if (user?.role === 'manager') {
    navItems.push(
      { to: '/manager', label: 'Control Center' },
      { to: '/book', label: 'New Booking' }
    );
  }

  const homeTarget = user ? getDashboardPathForRole(user.role) : '/';

  return (
    <header className="site-header">
      <div className="container navbar-inner">
        <Link
          id="nav-brand-link"
          to={homeTarget === '/customer' ? '/' : homeTarget}
          className="brand-mark"
          onClick={() => setMobileOpen(false)}
        >
          <span className="brand-monogram" aria-hidden="true">
            TM
          </span>
          <span className="brand-text">
            <span className="brand-name">Thames &amp; Mayfair</span>
            <span className="brand-sub">London Cleaning Care</span>
          </span>
        </Link>

        <nav className="nav-links" aria-label="Main navigation">
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={Boolean(item.end)}
              className={({ isActive }) =>
                `nav-link ${isActive ? 'active' : ''}`
              }
            >
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="nav-actions">
          {user && <NotificationBell />}

          {user ? (
            <>
              <div className="nav-user-pill">
                <span className="nav-user-name">{user.full_name}</span>
                <span className="nav-user-role">{user.role}</span>
              </div>
              <button
                id="nav-security-btn"
                type="button"
                className="btn btn-secondary btn-sm nav-desktop-auth"
                onClick={() => setSecurityOpen(true)}
              >
                <ShieldCheck size={15} aria-hidden="true" />
                <span>Security</span>
              </button>
              <button
                id="nav-logout-btn"
                type="button"
                className="btn btn-secondary btn-sm nav-desktop-auth"
                onClick={handleLogout}
              >
                <LogOut size={15} aria-hidden="true" />
                <span>Sign Out</span>
              </button>
            </>
          ) : (
            <div className="cluster nav-desktop-auth">
              <Link id="nav-login-link" to="/login" className="btn btn-secondary btn-sm">
                Sign In
              </Link>
              <Link id="nav-book-cta" to="/book" className="btn btn-primary btn-sm">
                Book Now
              </Link>
            </div>
          )}

          <button
            id="nav-mobile-menu-btn"
            type="button"
            className="nav-mobile-toggle"
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((prev) => !prev)}
          >
            {mobileOpen ? (
              <X size={19} aria-hidden="true" />
            ) : (
              <Menu size={19} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      <div className={`nav-mobile-drawer ${mobileOpen ? 'open' : ''}`}>
        {navItems.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={Boolean(item.end)}
            className={({ isActive }) =>
              `nav-link ${isActive ? 'active' : ''}`
            }
            onClick={() => setMobileOpen(false)}
          >
            {item.label}
          </NavLink>
        ))}

        <div className="nav-mobile-user">
          {user ? (
            <>
              <div>
                <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>
                  {user.full_name}
                </div>
                <div className="nav-user-role">{user.role}</div>
              </div>
              <div className="cluster">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setMobileOpen(false);
                    setSecurityOpen(true);
                  }}
                >
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span>Security</span>
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleLogout}
                >
                  <LogOut size={15} aria-hidden="true" />
                  <span>Sign Out</span>
                </button>
              </div>
            </>
          ) : (
            <div className="cluster" style={{ width: '100%' }}>
              <Link
                to="/login"
                className="btn btn-secondary btn-sm"
                style={{ flex: 1 }}
                onClick={() => setMobileOpen(false)}
              >
                Sign In
              </Link>
              <Link
                to="/book"
                className="btn btn-primary btn-sm"
                style={{ flex: 1 }}
                onClick={() => setMobileOpen(false)}
              >
                Book Now
              </Link>
            </div>
          )}
        </div>
      </div>

      <AccountSecurityModal
        isOpen={securityOpen}
        onClose={() => setSecurityOpen(false)}
      />
    </header>
  );
}
