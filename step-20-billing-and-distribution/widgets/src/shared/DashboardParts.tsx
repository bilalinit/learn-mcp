import type { FormEventHandler, ReactNode } from "react";

export function moneyLabel(amount: number, currency?: string): string {
  return currency
    ? new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(amount)
    : new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
}

export function KpiCards({ metrics }: { metrics: readonly { label: string; value: ReactNode }[] }) {
  return <dl className="sr-kpis sr-metrics">
    {metrics.map(({ label, value }) => <div className="sr-kpi" key={label}>
      <dt className="sr-kpi-label">{label}</dt><dd className="sr-kpi-value">{value}</dd>
    </div>)}
  </dl>;
}

export function DataTable<Row>({ label, rows, rowKey, columns }: {
  label: string;
  rows: readonly Row[];
  rowKey: (row: Row, index: number) => string | number;
  columns: readonly { label: string; cell: (row: Row) => ReactNode }[];
}) {
  return <div className="sr-table-scroll">
    <table className="sr-table" aria-label={label}>
      <thead><tr>{columns.map((column) => <th key={column.label} scope="col">{column.label}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={rowKey(row, index)}>
        {columns.map((column) => <td key={column.label}>{column.cell(row)}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

export function RevenueBars({ label, values, currency }: {
  label: string;
  values: readonly { label: string; value: number; projected?: boolean }[];
  currency?: string;
}) {
  const max = Math.max(1, ...values.map((row) => row.value));
  return <figure className="sr-chart">
    <figcaption>{label}</figcaption>
    <ul className="sr-bars">
      {values.map((row) => <li key={row.label}>
        <span>{row.label}{row.projected ? " projected" : ""}</span>
        <meter className={row.projected ? "sr-projected" : undefined} min={0} max={max} value={row.value}
          aria-label={`${row.label}${row.projected ? " projected" : ""} revenue`} />
        <strong>{moneyLabel(row.value, currency)}</strong>
      </li>)}
    </ul>
  </figure>;
}

export function WidgetForm({ label, onSubmit, children }: {
  label: string; onSubmit: FormEventHandler<HTMLFormElement>; children: ReactNode;
}) {
  return <form aria-label={label} onSubmit={onSubmit} className="sr-widget-form">{children}</form>;
}

export function ReportSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="sr-report-section"><h2>{title}</h2>{children}</section>;
}
