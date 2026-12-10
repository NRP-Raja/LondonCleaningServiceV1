import { KeyRound } from 'lucide-react';

const ENABLED =
  import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO_LOGIN === 'true';

const DEV_DEMO_PASS = import.meta.env.DEV ? 'LondonClean2026!' : '';

function getDemoPassword() {
  if (!ENABLED) return '';
  return import.meta.env.VITE_DEMO_PASSWORD || DEV_DEMO_PASS || '';
}

const DEMO_ACCOUNTS = ENABLED
  ? [
      {
        role: 'Manager',
        name: 'Eleanor Vance',
        email: 'manager@thamesmayfair.co.uk'
      },
      {
        role: 'Cleaner',
        name: 'Amelia Clark',
        email: 'amelia.clark@thamesmayfair.co.uk'
      },
      {
        role: 'Customer',
        name: 'Oliver Bennett',
        email: 'oliver.bennett@example.co.uk'
      }
    ]
  : [];

export default function DemoCredentialsHint({ onSelect }) {
  if (!ENABLED || DEMO_ACCOUNTS.length === 0) {
    return null;
  }

  const password = getDemoPassword();

  return (
    <div className="demo-credentials-box">
      <div className="demo-credentials-header">
        <span className="cluster" style={{ gap: '0.4rem' }}>
          <KeyRound size={14} aria-hidden="true" />
          <strong>Demo Quick-Fill Accounts</strong>
        </span>
        {password && <span>Password: {password}</span>}
      </div>

      <div className="demo-credentials-grid">
        {DEMO_ACCOUNTS.map((acct) => (
          <button
            key={acct.email}
            type="button"
            className="demo-account-btn"
            onClick={() => onSelect?.({ ...acct, password })}
            title={`Fill credentials for ${acct.name} (${acct.role})`}
          >
            <span className="demo-account-role">{acct.role}</span>
            <span className="demo-account-name">{acct.name}</span>
            <span className="demo-account-email">{acct.email}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
