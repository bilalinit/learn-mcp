import { confirmedOrder, operation, handoff, type Operation } from "./recovery";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { screenSchema, toolsByScreen, type Screen } from "../../src/widgets/contracts";
import { useMcpWidget } from "./shared/useMcpWidget";
import { WidgetErrorBoundary } from "./shared/ErrorBoundary";
import { Dashboard, Icon, money, type Args, type Order, type Write } from "./ui";
import { Purchasing } from "./Purchasing";
import { Inventory } from "./Inventory";
import { Orders } from "./Orders";
import "./style.css";

const titles = {
  dashboard: "Morning operations",
  buy: "Reorder & purchasing",
  stock: "Inventory",
  orders: "Purchase orders",
};
type Route = [Screen["screen"], Args];
// postMessage preserves undefined properties that JSON-RPC omits.
// Normalize once so the bridge and the server see the same filter and write arguments.
function wireArgs(args: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(args));
}

const envelope = z
  .object({
    errorType: z.string().optional(),
    confirmationRequired: z.boolean().optional(),
    overrunPaisa: z.number().int().optional(),
    result: z.unknown().optional(),
  })
  .passthrough();

function Root() {
  const host = useMcpWidget<Screen>("Stockroom", (x): x is Screen => screenSchema.safeParse(x).success);
  const [data, show] = useState<Screen>();
  const [busy, setBusy] = useState(false),
    lock = useRef(false);
  const [notice, say] = useState(""),
    [stale, block] = useState(false),
    [denied, deny] = useState(false);
  const [pending, remember] = useState<Operation>();
  const [formVersion, clearForms] = useState(0);
  const [verifying, verify] = useState(false);
  const [question, ask] = useState<{ message: string; answer: (value: string) => void }>();
  const [edit, setEdit] = useState<Order>();
  const [discard, guard] = useState<Route>();
  const dirty = useRef(false),
    history = useRef<Route[]>([]),
    generation = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const reset = () => {
    generation.current++;
    lock.current = false;
    setBusy(false);
    show(undefined);
    setEdit(undefined);
    verify(false);
    ask(undefined);
    guard(undefined);
    block(false);
    say("");
    history.current = [];
    dirty.current = false;
  };
  useEffect(() => {
    reset();
    deny(false);
    if (host.toolError || host.isCancelled || host.connectionError || host.noticeText) {
      say("Access unavailable or request cancelled. Reopen this view in the conversation.");
      return;
    }
    if (host.data) show(screenSchema.parse(host.data));
  }, [
    host.data,
    host.toolError,
    host.isCancelled,
    host.connectionError,
    host.noticeText,
    host.toolArgs,
  ]);
  const app = host.app;
  const enabled = host.supportsServerTools;
  const authorized =
    pending &&
    data &&
    pending.args.viewKey === data.meta.contextKey &&
    data.meta.actions.includes(pending.action);
  const current: Route = data ? [data.screen, data.meta.filters] : ["dashboard", {}];
  const fail = () => {
    reset();
    deny(true);
  };
  async function read([key, args]: Route, mode = "push", order?: Order) {
    if (!data || !app || lock.current || !enabled) return;
    if (!pending && dirty.current && key !== "buy") {
      guard([key, args]);
      return;
    }
    const epoch = generation.current;
    lock.current = true;
    setBusy(true);
    say("");
    try {
      const result = await app.callServerTool(
        { name: toolsByScreen[key], arguments: wireArgs(args) },
        { timeout: 20000 },
      );
      if (epoch !== generation.current) return;
      if (result.isError) {
        const code = envelope.safeParse(result.structuredContent).data?.errorType;
        if (!code || code === "forbidden" || code === "not_found") return fail();
        say("Could not load this view. Refresh or try again in conversation.");
        return;
      }
      const next = screenSchema.parse(result.structuredContent);
      if (next.meta.contextKey !== data.meta.contextKey || key !== next.screen) return fail();
      if (mode === "back" || mode === "discard") history.current.pop();
      else if (
        mode === "push" &&
        (key !== data.screen ||
          (!data.meta.filters.productId && args.productId) ||
          (!data.meta.filters.purchaseOrderId && args.purchaseOrderId))
      )
        history.current.push(current);
      if (key !== "buy" || order) setEdit(order);
      show(next);
      block(false);
      if (mode !== "refresh") heading.current?.focus();
      if (host.hostCapabilities?.updateModelContext)
        void app
          .updateModelContext({ structuredContent: { screen: key, filters: next.meta.filters } })
          .catch(() => {});
    } catch (error) {
      if (epoch === generation.current) {
        if (
          error instanceof z.ZodError ||
          (error instanceof Error &&
            /scope|unauthorized|forbidden|permission denied/i.test(error.message))
        )
          fail();
        else say("Could not refresh. Check the connection and try again.");
      }
    } finally {
      if (epoch === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  }
  const go = (s: Screen["screen"], args: Args = {}) => void read([s, args]);
  const back = () => void read(history.current.at(-1) ?? [current[0], {}], "back");
  async function submit(op: Operation) {
    if (
      !app ||
      !enabled ||
      !data ||
      lock.current ||
      stale ||
      (pending && (!authorized || pending !== op))
    )
      return;
    lock.current = true;
    setBusy(true);
    say("");
    // Retain identity through refresh, host notifications and interrupted retries.
    const retry = !!pending;
    remember(op);
    const epoch = generation.current;
    let latest: Route | undefined;
    try {
      const call = (extra: object) =>
        app.callServerTool(
          { name: op.name, arguments: wireArgs({ ...op.args, ...extra }) },
          { timeout: 60000 },
        );
      let result = await call({});
      if (epoch !== generation.current) return;
      if (envelope.safeParse(result.structuredContent).data?.confirmationRequired) {
        const { summary, confirmationToken } = z
          .object({ summary: z.string(), confirmationToken: z.string() })
          .parse(result.structuredContent);
        // Never put the sealed fallback token in a rendered message.
        const end = summary.lastIndexOf(" This client cannot show");
        if (end < 0 || summary.slice(0, end).includes(confirmationToken)) throw Error();
        const message = summary.slice(0, end);
        const confirmText = await new Promise<string>((answer) => ask({ message, answer }));
        if (epoch !== generation.current) return;
        ask(undefined);
        if (!confirmText) {
          if (!retry) remember(undefined);
          say("Confirmation declined.");
          return;
        }
        result = await call({ confirmationToken, confirmText });
      }
      if (epoch !== generation.current) return;
      const payload = envelope.parse(result.structuredContent);
      if (result.isError) {
        if (payload?.errorType === "forbidden" || payload?.errorType === "not_found") return fail();
        if (!["invalid_request", "tool_error", "rate_limited"].includes(payload.errorType ?? ""))
          throw Error();
        if (!retry) remember(undefined);
        const text = result.content?.[0]?.type === "text" ? result.content[0].text : "";
        if (/stale|changed|version|expired|no longer matches/i.test(text)) {
          block(true);
          say(
            /expired/i.test(text)
              ? "Confirmation expired or does not match. Refresh and confirm again."
              : "Order changed. Refresh to review current terms and confirm again.",
          );
          return;
        }

        say(
          typeof payload?.overrunPaisa === "number"
            ? "Explicit approval required for " +
                money(payload.overrunPaisa) +
                " overrun (" +
                payload.overrunPaisa +
                " paisa)."
            : /declin|cancelled/i.test(text)
              ? "Confirmation declined."
              : "Action refused. Check inputs and permissions, then request fresh confirmation if required.",
        );
        return;
      }
      if (payload.errorType || payload.confirmationRequired || payload.confirmationToken) throw Error();
      const id = confirmedOrder(op, payload.result === undefined ? payload : payload.result);
      remember(undefined);
      verify(false);
      dirty.current = false;
      clearForms((n) => n + 1);
      latest = ["orders", { purchaseOrderId: id }];
      block(true);
    } catch (error) {
      if (
        epoch === generation.current &&
        error instanceof Error &&
        /insufficient scope|unauthorized|forbidden|permission denied/i.test(error.message)
      )
        return fail();
      if (epoch === generation.current) {
        remember(op);
      }
    } finally {
      if (epoch === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
    if (latest) {
      const message =
        "Saved " +
        latest[1].purchaseOrderId +
        ". " +
        (op.name === "create_purchase_order" ? "Draft only. No funds committed." : "");
      await read(latest, "replace");
      if (epoch === generation.current)
        say((prev) => message + " " + (prev || "Review the latest order before continuing."));
    }
  }
  const write: Write = (name, args) => {
    if (!pending && !lock.current && data) {
      const id = data.screen === "orders" ? data.items[0]?.purchaseOrderId : undefined;
      void submit(operation(name, args, data.meta.contextKey, id));
    }
  };
  if (denied)
    return <p role="alert">Permission or company changed. Reopen Stockroom in the conversation.</p>;
  if (!data) return <p role="status">{notice || "Loading Stockroom…"}</p>;
  const { screen, meta } = data;
  return (
    <main style={host.safeAreaStyle}>
      <header className="brand">
        <b>
          <Icon name="brand" />
          Stockroom
        </b>
        <span className="company">{meta.companyName}</span>
        <span className="role">{meta.role.replaceAll("_", " ")}</span>
        <div className="actions">
          {history.current.length > 0 && (
            <button disabled={!enabled || busy} onClick={back}>
              ← Back
            </button>
          )}
          <button
            disabled={!enabled || busy}
            onClick={() =>
              stale && edit
                ? go("orders", { purchaseOrderId: edit.purchaseOrderId })
                : read(current, "refresh")
            }
          >
            <Icon name="refresh" />
            Refresh
          </button>
        </div>
      </header>
      <header className="title">
        <h1 ref={heading} tabIndex={-1}>{titles[screen]}</h1>
        <span><Icon name="calendar"/><time dateTime={data.businessDate}>{new Date(data.businessDate+"T12:00:00Z").toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric",timeZone:"UTC"})}</time></span>
      </header>
      {!enabled && (
        <p role="status">Read only here. Ask in conversation to filter, inspect or make changes.</p>
      )}
      {notice && (
        <p role="alert" className={notice.startsWith("Saved") ? "good" : "bad"}>
          {notice}
        </p>
      )}
      {screen === "orders" && meta.filters.purchaseOrderId && !history.current.length && (
        <button disabled={busy || !enabled} onClick={() => go("orders")}>
          All orders
        </button>
      )}
      {busy && !question && <p role="status">Waiting for host…</p>}
      {discard && (
        <aside>
          Discard unsaved draft?{" "}
          <button
            onClick={() => {
              dirty.current = false;
              guard(undefined);
              void read(discard, "discard");
            }}
          >
            Discard draft
          </button>
          <button onClick={() => guard(undefined)}>Keep editing</button>
        </aside>
      )}
      {pending && !busy && (
        <aside aria-label="Unresolved operation">
          <p role="alert" className="bad">
            Outcome uncertain. The server may already have saved this action. Refreshing or inspecting
            orders does not resolve it.
          </p>
          {authorized ? (
            <>
              <details>
                <summary>Conversation handoff</summary>
                <p>
                  Ask the assistant to check the outcome first. For a retry use these exact arguments
                  with the original viewKey from the tool result’s meta.contextKey. Confirm again if
                  prompted.
                </p>
                <pre>{handoff(pending)}</pre>
              </details>
              <button disabled={!enabled || stale} onClick={() => submit(pending)}>
                Retry identical request
              </button>
              {!verifying ? (
                <button onClick={() => verify(true)}>Stop and verify</button>
              ) : (
                <button
                  disabled={!enabled}
                  onClick={() =>
                    go("orders", pending.orderId ? { purchaseOrderId: pending.orderId } : {})
                  }
                >
                  Inspect orders
                </button>
              )}
            </>
          ) : (
            <p>Access changed. Return to the original company and role to verify this action.</p>
          )}
          {(verifying || !authorized) && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (new FormData(e.currentTarget).get("abandon") !== "ABANDON") return;
                dirty.current = false;
                clearForms((n) => n + 1);
                remember(undefined);
                verify(false);
                block(true);
                say("Recovery abandoned. Refresh before starting a separate action.");
              }}
            >
              <label>
                Abandon recovery only after checking the outcome. This cannot undo a saved action. A new
                submission may create a duplicate. Type ABANDON to discard the reference.
                <input name="abandon" required pattern="ABANDON" autoComplete="off" />
              </label>
              <button>Abandon recovery</button>
            </form>
          )}
        </aside>
      )}
      {question && (
        <form
          className="pad"
          onSubmit={(e) => {
            e.preventDefault();
            question.answer(String(new FormData(e.currentTarget).get("answer")));
          }}
        >
          <label>
            {question.message}
            <input autoFocus name="answer" required autoComplete="off" />
          </label>
          <button className="primary">Confirm</button>
          <button type="button" onClick={() => question.answer("")}>
            Decline
          </button>
        </form>
      )}
      <fieldset
        key={meta.contextKey + ":" + generation.current + ":" + formVersion}
        disabled={busy || !enabled || stale || (!!pending && screen !== "orders") || !!discard}
        aria-busy={busy}
      >
        {screen === "dashboard" ? (
          <Dashboard d={data} go={go} />
        ) : screen === "stock" ? (
          <Inventory d={data} go={go} back={back} />
        ) : screen === "buy" ? (
          <Purchasing d={data} go={go} edit={edit} write={write} dirty={() => (dirty.current = true)} />
        ) : (
          <Orders
            key={String(meta.filters.purchaseOrderId) + data.items[0]?.version}
            d={pending ? { ...data, meta: { ...meta, actions: [] } } : data}
            go={go}
            write={write}
            edit={(o) => read(["buy", { supplierSearch: o.supplierName }], "push", o)}
          />
        )}
      </fieldset>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <WidgetErrorBoundary widgetName="Stockroom">
    <Root />
  </WidgetErrorBoundary>,
);
