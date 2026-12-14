import { Navigate, Route, Routes } from 'react-router-dom';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import Navbar from './components/Navbar.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import HomePage from './pages/HomePage.jsx';
import BookingFlowPage from './pages/BookingFlowPage.jsx';
import GuestLookupPage from './pages/GuestLookupPage.jsx';
import LoginPage from './pages/LoginPage.jsx';
import CustomerDashboard from './pages/CustomerDashboard.jsx';
import CleanerDashboard from './pages/CleanerDashboard.jsx';
import ManagerDashboard from './pages/ManagerDashboard.jsx';

export default function App() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100vh' }}>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <Navbar />
      <main id="main-content" tabIndex={-1} style={{ flex: 1 }}>
        <ErrorBoundary>
          <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/book" element={<BookingFlowPage />} />
          <Route path="/guest-lookup" element={<GuestLookupPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/customer"
            element={
              <ProtectedRoute roles={['customer']}>
                <CustomerDashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/cleaner"
            element={
              <ProtectedRoute roles={['cleaner']}>
                <CleanerDashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/manager"
            element={
              <ProtectedRoute roles={['manager']}>
                <ManagerDashboard />
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </ErrorBoundary>
      </main>
      <footer className="site-footer">
        <div className="container footer-inner">
          <span>
            &copy; {new Date().getFullYear()} Thames &amp; Mayfair Cleaning Ltd.
            18 Hanover Square, Mayfair, London W1S 1HX.
          </span>
          <span>Regulated London Domestic &amp; Commercial Cleaning Platform</span>
        </div>
      </footer>
    </div>
  );
}
