import { Search, UserPlus } from 'lucide-react';
import { formatGBP } from '../../api/client.js';
import StatusBadge from '../StatusBadge.jsx';

export default function CustomersTab({
  customers,
  customerSearch,
  setCustomerSearch,
  loadingCustomers,
  togglingCustomerId,
  onOpenAddCustomer,
  onSearchCustomers,
  onOpenEditCustomer,
  onToggleCustomerActive
}) {
  return (
    <div className="stack-md">
      <div className="cluster-between">
        <div>
          <h2>Customers Directory</h2>
          <p className="text-sage" style={{ fontSize: '0.88rem' }}>
            Registered London residential and corporate accounts with lifetime spend.
          </p>
        </div>
        <button
          id="btn-add-customer"
          type="button"
          className="btn btn-primary"
          onClick={onOpenAddCustomer}
        >
          <UserPlus size={16} />
          <span>Add Customer</span>
        </button>
      </div>

      <div className="filter-bar">
        <div className="field">
          <label className="label" htmlFor="mgr-customer-search">
            Search Customers
          </label>
          <input
            id="mgr-customer-search"
            type="search"
            className="input"
            placeholder="Search by name, email, phone, postcode..."
            value={customerSearch}
            onChange={(e) => setCustomerSearch(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => onSearchCustomers(customerSearch)}
        >
          <Search size={15} />
          <span>Search</span>
        </button>
      </div>

      <div className="table-wrap">
        {loadingCustomers ? (
          <div className="loading-center">
            <div className="spinner" />
            <span>Loading customers...</span>
          </div>
        ) : customers.length === 0 ? (
          <div className="empty-state" style={{ margin: '1rem' }}>
            No customers found.
          </div>
        ) : (
          <table className="data-table" id="mgr-customers-table">
            <thead>
              <tr>
                <th>Customer</th>
                <th>Default London Address</th>
                <th>Bookings</th>
                <th>Lifetime Spend</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {customers.map((cust) => (
                <tr key={cust.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{cust.full_name}</div>
                    <div className="mgr-subline">{cust.email}</div>
                    {cust.phone && <div className="mgr-subline">{cust.phone}</div>}
                  </td>
                  <td>
                    <div>{cust.default_address || '—'}</div>
                    {cust.default_postcode && (
                      <div className="mgr-subline">
                        <strong>{cust.default_postcode}</strong>
                      </div>
                    )}
                  </td>
                  <td className="tabular-nums">
                    <strong>{cust.booking_count}</strong> total
                    <div className="mgr-subline">
                      {cust.completed_count} completed
                    </div>
                  </td>
                  <td className="tabular-nums" style={{ fontWeight: 600 }}>
                    {formatGBP(cust.lifetime_spend_pence)}
                  </td>
                  <td>
                    <StatusBadge
                      status={cust.is_active ? 'available' : 'inactive'}
                      label={cust.is_active ? 'Active' : 'Inactive'}
                    />
                  </td>
                  <td>
                    <div className="cluster" style={{ gap: '0.45rem' }}>
                      <button
                        id={`btn-edit-customer-${cust.id}`}
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onOpenEditCustomer(cust)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${
                          cust.is_active
                            ? 'btn-danger-outline'
                            : 'btn-secondary'
                        }`}
                        disabled={togglingCustomerId !== null}
                        onClick={() => onToggleCustomerActive(cust)}
                      >
                        {togglingCustomerId === cust.id
                          ? 'Updating...'
                          : cust.is_active
                            ? 'Deactivate'
                            : 'Activate'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
