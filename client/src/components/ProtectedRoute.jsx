import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';

export function getDashboardPathForRole(role) {
  switch (role) {
    case 'manager':
      return '/manager';
    case 'cleaner':
      return '/cleaner';
    case 'customer':
      return '/customer';
    default:
      return '/';
  }
}

export default function ProtectedRoute({ roles, children, redirectTo = '/login' }) {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="loading-center" role="status" aria-live="polite">
        <div className="spinner" />
        <span>Verifying session...</span>
      </div>
    );
  }

  if (!user) {
    return <Navigate to={redirectTo} replace state={{ from: location }} />;
  }

  if (Array.isArray(roles) && roles.length > 0 && !roles.includes(user.role)) {
    return <Navigate to={getDashboardPathForRole(user.role)} replace />;
  }

  return children;
}
