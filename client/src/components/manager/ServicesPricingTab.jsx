export default function ServicesPricingTab({
  loadingConfig,
  servicesDrafts,
  setServicesDrafts,
  addonsDrafts,
  setAddonsDrafts,
  settingsDraft,
  setSettingsDraft,
  savingConfigId,
  handleSaveService,
  handleSaveAddon,
  handleSaveSettings
}) {
  return (
    <div className="stack-lg">
      {loadingConfig ? (
        <div className="loading-center">
          <div className="spinner" />
          <span>Loading pricing &amp; policy rules...</span>
        </div>
      ) : (
        <>
          <section className="stack-md">
            <div>
              <h2>Service Rates &amp; Duration Rules</h2>
              <p className="text-sage" style={{ fontSize: '0.88rem' }}>
                Live GBP rates and time estimates applied immediately to the customer quote engine.
              </p>
            </div>
            <div className="mgr-service-grid">
              {servicesDrafts.map((svc, idx) => (
                <div key={svc.id} className="card">
                  <div className="card-header">
                    <div>
                      <h3>{svc.name}</h3>
                      <span className="mgr-subline">Slug: {svc.slug}</span>
                    </div>
                    <label className="cluster" style={{ fontSize: '0.82rem' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(svc.is_active)}
                        onChange={(e) => {
                          const next = [...servicesDrafts];
                          next[idx] = { ...svc, is_active: e.target.checked };
                          setServicesDrafts(next);
                        }}
                      />
                      <span>Active</span>
                    </label>
                  </div>
                  <div className="card-body stack-sm">
                    <div className="form-grid">
                      <div className="field">
                        <label className="label">Base Price (£)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="input tabular-nums"
                          value={svc.base_price_gbp}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              base_price_gbp: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                      <div className="field">
                        <label className="label">Per Bedroom (£)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="input tabular-nums"
                          value={svc.per_bedroom_gbp}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              per_bedroom_gbp: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                      <div className="field">
                        <label className="label">Per Bathroom (£)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="input tabular-nums"
                          value={svc.per_bathroom_gbp}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              per_bathroom_gbp: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                      <div className="field">
                        <label className="label">Per 100 sq ft (£)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          className="input tabular-nums"
                          value={svc.per_100sqft_gbp}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              per_100sqft_gbp: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                    </div>

                    <div className="form-grid-3">
                      <div className="field">
                        <label className="label">Base Mins</label>
                        <input
                          type="number"
                          min="15"
                          className="input tabular-nums"
                          value={svc.base_duration_mins}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              base_duration_mins: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                      <div className="field">
                        <label className="label">Mins/Bed</label>
                        <input
                          type="number"
                          min="0"
                          className="input tabular-nums"
                          value={svc.mins_per_bedroom}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              mins_per_bedroom: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                      <div className="field">
                        <label className="label">Mins/Bath</label>
                        <input
                          type="number"
                          min="0"
                          className="input tabular-nums"
                          value={svc.mins_per_bathroom}
                          onChange={(e) => {
                            const next = [...servicesDrafts];
                            next[idx] = {
                              ...svc,
                              mins_per_bathroom: e.target.value
                            };
                            setServicesDrafts(next);
                          }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="card-footer cluster-between">
                    <span className="text-muted" style={{ fontSize: '0.78rem' }}>
                      ID #{svc.id}
                    </span>
                    <button
                      id={`btn-save-service-${svc.slug}`}
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingConfigId === `svc-${svc.id}`}
                      onClick={() => handleSaveService(svc)}
                    >
                      {savingConfigId === `svc-${svc.id}`
                        ? 'Saving...'
                        : 'Save Service'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="stack-md">
            <h2>Optional Add-ons</h2>
            <div className="card">
              {addonsDrafts.map((addon, idx) => (
                <div key={addon.id} className="mgr-addon-row">
                  <div className="field">
                    <label className="label">Add-on Name</label>
                    <input
                      type="text"
                      className="input"
                      value={addon.name}
                      onChange={(e) => {
                        const next = [...addonsDrafts];
                        next[idx] = { ...addon, name: e.target.value };
                        setAddonsDrafts(next);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="label">Price (£)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="input tabular-nums"
                      value={addon.price_gbp}
                      onChange={(e) => {
                        const next = [...addonsDrafts];
                        next[idx] = { ...addon, price_gbp: e.target.value };
                        setAddonsDrafts(next);
                      }}
                    />
                  </div>
                  <div className="field">
                    <label className="label">Extra Mins</label>
                    <input
                      type="number"
                      min="0"
                      className="input tabular-nums"
                      value={addon.extra_duration_mins}
                      onChange={(e) => {
                        const next = [...addonsDrafts];
                        next[idx] = {
                          ...addon,
                          extra_duration_mins: e.target.value
                        };
                        setAddonsDrafts(next);
                      }}
                    />
                  </div>
                  <label className="cluster" style={{ paddingBottom: '0.45rem' }}>
                    <input
                      type="checkbox"
                      checked={Boolean(addon.is_active)}
                      onChange={(e) => {
                        const next = [...addonsDrafts];
                        next[idx] = { ...addon, is_active: e.target.checked };
                        setAddonsDrafts(next);
                      }}
                    />
                    <span>Active</span>
                  </label>
                  <button
                    id={`btn-save-addon-${addon.slug}`}
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={savingConfigId === `addon-${addon.id}`}
                    onClick={() => handleSaveAddon(addon)}
                  >
                    {savingConfigId === `addon-${addon.id}`
                      ? 'Saving...'
                      : 'Save'}
                  </button>
                </div>
              ))}
            </div>
          </section>

          <section className="stack-md">
            <h2>Cancellation, Reschedule &amp; VAT Policy Rules</h2>
            <form className="card" onSubmit={handleSaveSettings}>
              <div className="card-body form-grid-3">
                <div className="field">
                  <label className="label" htmlFor="setting-company-name">
                    Trading Name
                  </label>
                  <input
                    id="setting-company-name"
                    type="text"
                    className="input"
                    value={settingsDraft.company_name || ''}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        company_name: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="setting-free-cancel">
                    Free Cancellation (Hours Prior)
                  </label>
                  <input
                    id="setting-free-cancel"
                    type="number"
                    min="0"
                    className="input tabular-nums"
                    value={settingsDraft.free_cancel_hours || '24'}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        free_cancel_hours: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="setting-partial-cancel">
                    Partial Refund Window (Hours Prior)
                  </label>
                  <input
                    id="setting-partial-cancel"
                    type="number"
                    min="0"
                    className="input tabular-nums"
                    value={settingsDraft.partial_cancel_hours || '12'}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        partial_cancel_hours: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="setting-partial-percent">
                    Partial Refund (%)
                  </label>
                  <input
                    id="setting-partial-percent"
                    type="number"
                    min="0"
                    max="100"
                    className="input tabular-nums"
                    value={settingsDraft.partial_refund_percent || '50'}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        partial_refund_percent: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="setting-min-reschedule">
                    Min Reschedule Notice (Hours)
                  </label>
                  <input
                    id="setting-min-reschedule"
                    type="number"
                    min="0"
                    className="input tabular-nums"
                    value={settingsDraft.min_reschedule_hours || '12'}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        min_reschedule_hours: e.target.value
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="setting-vat-rate">
                    UK VAT Rate (%)
                  </label>
                  <input
                    id="setting-vat-rate"
                    type="number"
                    min="0"
                    max="100"
                    className="input tabular-nums"
                    value={settingsDraft.vat_rate_percent || '20'}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        vat_rate_percent: e.target.value
                      }))
                    }
                  />
                </div>
              </div>
              <div className="card-footer cluster-between">
                <span className="text-sage" style={{ fontSize: '0.82rem' }}>
                  Changes apply immediately to customer self-service cancellation/reschedule previews and VAT calculations.
                </span>
                <button
                  id="btn-save-policy-settings"
                  type="submit"
                  className="btn btn-primary"
                  disabled={savingConfigId === 'settings'}
                >
                  {savingConfigId === 'settings'
                    ? 'Saving Policy...'
                    : 'Save Policy Settings'}
                </button>
              </div>
            </form>
          </section>
        </>
      )}
    </div>
  );
}
