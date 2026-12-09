import { useState } from "preact/hooks";
import type { Account } from "../cloud/accounts.ts";
import { t } from "../i18n.ts";
import * as pagesCss from "../styles/pages.css.ts";
import { MobileBack, Segmented, Waiting } from "../ui.tsx";
import * as css from "./console.css.ts";
import { LoadChart } from "./relays.tsx";
import { Failed, useKept } from "./shared.tsx";
import type { ClientMetricsView, MetricsSection, MetricsTable, Range } from "./types.ts";

export function MetricsPage({ account }: { account: Account }) {
  const [range, setRange] = useState<Range>("day");
  const { value: view, error } = useKept<ClientMetricsView>({ topic: "adminClientMetrics", account: account.sub, range });
  const word = (key: string) => t(`web-pages.admin.metrics.${key}`);
  const empty = word("empty");
  return (
    <div className={pagesCss.page}>
      <div className={css.metricsLayout}>
        <MobileBack to="/" label={t("web-pages.admin.title")} />
        <header className={pagesCss.pageHead}>
          <div><h1>{t("web-pages.admin.metrics")}</h1><p className={css.hint}>{word("lead")}</p></div>
        </header>
        {view && <div className={css.metricsPicker}>
          <Segmented<Range> label={t("web-pages.admin.relays.range")} value={range} onChange={setRange}
            options={view.ranges.map(({ id, label }) => ({ value: id, label }))} />
        </div>}
        <Failed error={error} />
        {!view && !error && <Waiting sample={<p className={css.relaysNone}>{empty}</p>} />}
        {view?.empty && <p className={css.relaysNone}>{empty}</p>}
        {view && !view.empty && (
          <>
            <dl className={css.metricsSummary}>
              {view.numbers.map((n) => (
                <div key={n.label} className={pagesCss.card}><dt>{n.label}</dt><dd>{n.value}</dd></div>
              ))}
            </dl>
            {view.sync && <Section id="metrics-sync" title={word("sync")} note={word("syncNote")} section={view.sync} ticks={view.ticks} />}
            <Section id="metrics-local" title={word("local")} note={word("localNote")} section={view.local} ticks={view.ticks} />
            <Section id="metrics-network" title={word("network")} note={word("networkNote")} section={view.network} ticks={view.ticks} />
          </>
        )}
      </div>
    </div>
  );
}

function Section({ id, title, note, section, ticks }: {
  id: string;
  title: string;
  note: string;
  section: MetricsSection;
  ticks: ClientMetricsView["ticks"];
}) {
  return (
    <section className={pagesCss.card} aria-labelledby={id}>
      <div>
        <h2 id={id} className={css.metricsHeading}>{title}</h2>
        <p className={css.hint}>{note}</p>
      </div>
      <div className={css.hubCharts}>
        {section.charts.map((chart) => <LoadChart key={chart.id} chart={chart} ticks={ticks} />)}
      </div>
      <div className={css.metricsTables}>
        {section.tables.filter((table) => table.rows.length > 0).map((table) => <Table key={table.id} table={table} />)}
      </div>
    </section>
  );
}

function Table({ table }: { table: MetricsTable }) {
  return (
    <table className={css.metricsTable}>
      <caption>{table.title}</caption>
      <thead><tr>{table.columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>
        {table.rows.map(({ label, cells }) => (
          <tr key={label}><th scope="row">{label}</th>{cells.map((cell, i) => <td key={i}>{cell}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}
