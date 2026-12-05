// Monoid Hub operator settings: Hub URL, rollout mode (off / allowlist / all), and dynamically generated
// post-quantum ML-DSA-87 signing key (with 24 h grace rotation and /.well-known/monoid-hub-keys URL).
import { useEffect, useState } from "preact/hooks";
import { Fragment } from "preact/compat";
import { Link } from "wouter-preact";
import { ChevronRight } from "@stillfail/ui/icons.tsx";
import { useToast } from "@stillfail/ui/toast.tsx";
import type { Account } from "../cloud/accounts.ts";
import { admin, useAction, type AdminHubConfig, type AdminHubMode } from "../cloud/api.ts";
import { Button, Confirm, CopyCommand, Dialog, ErrorLine, Field, ICON, MobileBack, Segmented, StatusDot, TextInput, Waiting } from "../ui.tsx";
import * as pagesCss from "../styles/pages.css.ts";
import * as shellCss from "../styles/shell.css.ts";
import { t } from "../i18n.ts";
import * as css from "./console.css.ts";
import { LoadChart } from "./relays.tsx";
import { Failed, PATH, useKept } from "./shared.tsx";
import type { HubLoadView, Range } from "./types.ts";

export function HubPage({ account }: { account: Account }) {
  const toast = useToast();
  const { value: cfg, error } = useKept<AdminHubConfig>({ topic: "admin", account: account.sub, list: "hub" });
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<AdminHubMode>("allowlist");
  const [dirty, setDirty] = useState(false);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);

  useEffect(() => {
    if (!cfg || dirty) return;
    if (syncedAt === cfg.updated_at && cfg.url === url && cfg.mode === mode) return;
    setUrl(cfg.url);
    setMode(cfg.mode);
    setSyncedAt(cfg.updated_at);
  }, [cfg?.url, cfg?.mode, cfg?.updated_at, dirty]);

  const save = useAction(
    () => admin.hubSet(account.sub, { url: url.trim(), mode }),
    () => {
      setSyncedAt(null);
      setDirty(false);
      toast(t("web-pages.admin.hub.saved"));
    },
  );
  const onSaveClick = () => {
    if (mode === "all" && cfg?.mode !== "all") {
      setConfirmAll(true);
      return;
    }
    void save.run();
  };
  const rotate = useAction(
    () => admin.hubRotateKey(account.sub),
    () => toast(t("web-pages.admin.hub.rotated")),
  );

  const modeOptions: { value: AdminHubMode; label: string }[] = [
    { value: "off", label: t("web-pages.admin.hub.mode.off") },
    { value: "allowlist", label: t("web-pages.admin.hub.mode.allowlist") },
    { value: "all", label: t("web-pages.admin.hub.mode.all") },
  ];

  return (
    <div className={`${pagesCss.page} ${css.mid}`}>
      <MobileBack to="/" label={t("web-pages.admin.title")} />
      <header className={pagesCss.pageHead}>
        <div>
          <h1>{t("web-pages.admin.hub")}</h1>
          <p className={css.hint}>{t("web-pages.admin.hub.lead")}</p>
        </div>
      </header>
      <HubStats account={account} />
      <Failed error={error} />
      {!cfg ? (
        !error && <Waiting sample={<section className={pagesCss.card}><p className={css.hint}>{t("web-pages.admin.hub.lead")}</p></section>} />
      ) : (
        <>
          <section className={pagesCss.card}>
            <Field label={t("web-pages.admin.hub.url")} htmlFor="hub-url" hint={t("web-pages.admin.hub.urlHint")}>
              <TextInput
                id="hub-url"
                placeholder="wss://hub.monoid.build/v1/hub/ws"
                value={url}
                onChange={(e) => { setUrl(e.currentTarget.value); setDirty(true); }}
              />
            </Field>
            <Field label={t("web-pages.admin.hub.mode")} hint={t("web-pages.admin.hub.modeHint")}>
              <Segmented<AdminHubMode>
                label={t("web-pages.admin.hub.mode")}
                value={mode}
                onChange={(v) => { setMode(v); setDirty(true); }}
                options={modeOptions}
              />
            </Field>
            {save.error && <ErrorLine>{save.error.message}</ErrorLine>}
            <div className={css.actions}>
              <Button variant="primary" busy={save.busy} disabled={!dirty} onClick={onSaveClick}>
                {t("web-pages.admin.hub.save")}
              </Button>
              <Link className={css.line} to={`${PATH.workspaces}?filter=hub`}>
                <span className={css.grow}>{t("web-pages.admin.hub.allowlistCount", { n: cfg.enabled_workspaces })}</span>
                <ChevronRight {...ICON} />
              </Link>
            </div>
          </section>

          <section className={pagesCss.card}>
            <div className={css.group}>{t("web-pages.admin.hub.signingKey")}</div>
            <p className={css.hint}>{t("web-pages.admin.hub.signingKeyHint")}</p>
            <dl className={css.kv}>
              <dt>{t("web-pages.admin.hub.keyId")}</dt>
              <dd className={shellCss.mono}>{cfg.key_id}</dd>
              <dt>{t("web-pages.admin.hub.algorithm")}</dt>
              <dd className={shellCss.mono}>ML-DSA-87 (FIPS 204)</dd>
              {cfg.prev_key_id && (
                <>
                  <dt>{t("web-pages.admin.hub.prevKey")}</dt>
                  <dd className={shellCss.mono}>{cfg.prev_key_id}</dd>
                </>
              )}
            </dl>
            <Field label={t("web-pages.admin.hub.keysUrl")} hint={t("web-pages.admin.hub.keysUrlHint")}>
              <div className={css.command}><CopyCommand text={cfg.keys_url} /></div>
            </Field>
            <Field label={t("web-pages.admin.hub.publicKey")} hint={t("web-pages.admin.hub.publicKeyHint")}>
              <div className={css.command}><CopyCommand text={cfg.public_key} /></div>
            </Field>
            {rotate.error && <ErrorLine>{rotate.error.message}</ErrorLine>}
            <div className={css.actions}>
              <Button variant="danger" busy={rotate.busy} onClick={() => setRotating(true)}>
                {t("web-pages.admin.hub.rotate")}
              </Button>
            </div>
          </section>
          {cfg.report_url && <HubReportCredentials key={account.sub} account={account} config={cfg} />}
        </>
      )}
      <Confirm
        open={confirmAll}
        onClose={() => setConfirmAll(false)}
        onConfirm={() => { setConfirmAll(false); void save.run(); }}
        title={t("web-pages.admin.hub.allConfirm")}
        action={t("web-pages.admin.hub.save")}
        description={t("web-pages.admin.hub.allConfirmBody")}
      />
      <Confirm
        open={rotating}
        onClose={() => setRotating(false)}
        onConfirm={() => { setRotating(false); void rotate.run(); }}
        title={t("web-pages.admin.hub.rotateConfirm")}
        action={t("web-pages.admin.hub.rotate")}
        description={t("web-pages.admin.hub.rotateBody")}
      />
    </div>
  );
}

function HubStats({ account }: { account: Account }) {
  const [range, setRange] = useState<Range>("day");
  const { value: view, error } = useKept<HubLoadView>({ topic: "adminHubLoad", account: account.sub, range });
  const title = t("web-pages.admin.hub.stats");
  const empty = t("web-pages.admin.hub.statsEmpty");
  return (
    <section className={`${pagesCss.card} ${css.relay}`} aria-label={title}>
      <div className={css.hubStatsHead}>
        <h2>{title}</h2>
        {view && !view.empty && (
          <Segmented<Range> label={t("web-pages.admin.relays.range")} value={range} onChange={setRange}
            options={view.ranges.map(({ id, label }) => ({ value: id, label }))} />
        )}
      </div>
      <Failed error={error} />
      {!view && !error && <Waiting sample={<p className={css.relaysNone}>{empty}</p>} />}
      {view?.empty && <p className={css.relaysNone}>{empty}</p>}
      {view && !view.empty && (
        <>
          <dl className={css.hubNumbers}>
            {view.numbers.map((n) => (
              <div key={n.label}><dt>{n.label}</dt><dd data-tone={n.tone}>{n.value}</dd></div>
            ))}
          </dl>
          {view.charts.slice(0, 1).map((chart) => <LoadChart key={chart.id} chart={chart} ticks={view.ticks} />)}
          <div className={css.hubCharts}>
            {view.charts.slice(1).map((chart) => <LoadChart key={chart.id} chart={chart} ticks={view.ticks} />)}
          </div>
          <div className={css.hubPods}>
            <h3 className={css.group}>{t("web-pages.admin.hub.podHealth")}</h3>
            {view.pods.length === 0 && <p className={css.relaysNone}>{t("web-pages.admin.hub.podsEmpty")}</p>}
            {view.pods.map((pod) => (
              <div key={pod.id} className={css.hubPod}>
                <StatusDot state={pod.state} label={pod.status} />
                <div className={css.hubPodInfo}>
                  <div className={css.hubPodHead}>
                    <b>{pod.id}</b>
                    <span>{pod.seen}</span>
                  </div>
                  <span className={css.hint}>{pod.nats}</span>
                </div>
                <dl className={css.probeItems}>
                  {pod.numbers.map((n) => <div key={n.label}><dt>{n.label}</dt><dd>{n.value}</dd></div>)}
                </dl>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function HubReportCredentials({ account, config }: { account: Account; config: AdminHubConfig }) {
  const [open, setOpen] = useState(false);
  const configured = config.report_token_configured;
  const label = t(configured ? "web-pages.admin.hub.reportRotate" : "web-pages.admin.hub.reportGenerate");
  return (
    <section className={pagesCss.card} aria-label={t("web-pages.admin.hub.reportCredentials")}>
      <div className={css.group}>{t("web-pages.admin.hub.reportCredentials")}</div>
      <Field label={t("web-pages.admin.hub.reportUrl")} hint={t("web-pages.admin.hub.reportUrlHint")}>
        <div className={css.command}><CopyCommand text={config.report_url} /></div>
      </Field>
      {config.report_token_prefix && (
        <dl className={css.kv}>
          <dt>{t("web-pages.admin.hub.reportToken")}</dt>
          <dd className={shellCss.mono}>{config.report_token_prefix}…</dd>
        </dl>
      )}
      <div className={css.actions}>
        <Button variant={configured ? "danger" : "primary"} onClick={() => setOpen(true)}>{label}</Button>
      </div>
      {open && <HubReportTokenDialog account={account} configured={configured} label={label} onClose={() => setOpen(false)} />}
    </section>
  );
}

function HubReportTokenDialog({ account, configured, label, onClose }: { account: Account; configured: boolean; label: string; onClose(): void }) {
  const rotate = useAction(() => admin.hubRotateReportToken(account.sub));
  const token = rotate.result?.report_token;
  return (
    <Dialog open wide onClose={() => { if (!rotate.busy) onClose(); }}
      title={token ? t("web-pages.admin.hub.reportToken") : label}
      description={t(token ? "web-pages.admin.hub.reportCopyHint" : configured ? "web-pages.admin.hub.reportRotateHint" : "web-pages.admin.hub.reportGenerateHint")}
      footer={token ? <Button variant="primary" onClick={onClose}>{t("common.done")}</Button> : (
        <Fragment>
          <Button variant="ghost" disabled={rotate.busy} onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant={configured ? "danger" : "primary"} busy={rotate.busy} onClick={() => void rotate.run()}>{label}</Button>
        </Fragment>
      )}>
      {token && <CopyCommand text={token} />}
      {rotate.error && <ErrorLine>{rotate.error.message}</ErrorLine>}
    </Dialog>
  );
}
