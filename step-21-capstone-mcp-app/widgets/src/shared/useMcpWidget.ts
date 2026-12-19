import type { CallToolResult } from "@modelcontextprotocol/client";
import {
  applyDocumentTheme,
  applyHostStyleVariables,
  type App,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { useApp, useDocumentTheme } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { extractToolResultData, type PayloadValidator } from "./payload";

export { extractToolResultData };

export const SERVER_TOOL_TIMEOUT_MS = 15_000;

export interface McpWidgetState<TData, TArgs = Record<string, unknown>> {
  app: App | null;
  isConnected: boolean;
  connectionError: Error | null;
  hostContext: McpUiHostContext | undefined;
  hostCapabilities: McpUiHostCapabilities | undefined;
  supportsServerTools: boolean;
  theme: "light" | "dark";
  safeAreaStyle: CSSProperties;
  data: TData | null;
  toolArgs: TArgs | null;
  isStreamingInput: boolean;
  isCancelled: boolean;
  toolError: string | null;
  noticeText: string | null;
  applyToolResult: (result: CallToolResult) => void;
}

function syncHostContextStyles(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme === "dark" || ctx.theme === "light") {
    applyDocumentTheme(ctx.theme);
    document.documentElement.classList.toggle("dark", ctx.theme === "dark");
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

export function useMcpWidget<TData, TArgs = Record<string, unknown>>(
  widgetName: string,
  validate?: PayloadValidator<TData>
): McpWidgetState<TData, TArgs> {
  const [hostContext, setHostContext] = useState<McpUiHostContext | undefined>(undefined);
  const [hostCapabilities, setHostCapabilities] = useState<McpUiHostCapabilities | undefined>(
    undefined
  );
  const [data, setData] = useState<TData | null>(null);
  const [toolArgs, setToolArgs] = useState<TArgs | null>(null);
  const [isStreamingInput, setIsStreamingInput] = useState(false);
  const [isCancelled, setIsCancelled] = useState(false);
  const [toolError, setToolError] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const validateRef = useRef(validate);
  validateRef.current = validate;

  const applyToolResult = useCallback((result: CallToolResult) => {
    setIsStreamingInput(false);
    setIsCancelled(false);
    const extracted = extractToolResultData<TData>(result, validateRef.current);
    if (extracted.errorText !== null) {
      setData(null);
      setToolError(extracted.errorText);
      setNoticeText(null);
      return;
    }
    if (extracted.noticeText !== null) {
      setToolError(null);
      setData(null);
      setNoticeText(extracted.noticeText);
      return;
    }
    if (extracted.data !== null) {
      setToolError(null);
      setNoticeText(null);
      setData(extracted.data);
    }
  }, []);

  const { app, isConnected, error } = useApp({
    appInfo: { name: widgetName, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (createdApp) => {
      createdApp.ontoolinputpartial = (params) => {
        setData(null);
        setToolError(null);
        setNoticeText(null);
        setIsStreamingInput(true);
        setIsCancelled(false);
        if (params.arguments) {
          setToolArgs(params.arguments as TArgs);
        }
      };

      createdApp.ontoolinput = (params) => {
        setData(null);
        setToolError(null);
        setNoticeText(null);
        setIsCancelled(false);
        if (params.arguments) {
          setToolArgs(params.arguments as TArgs);
        }
      };

      createdApp.ontoolresult = (result) => {
        applyToolResult(result);
      };

      createdApp.ontoolcancelled = () => {
        setData(null);
        setToolError(null);
        setNoticeText(null);
        setIsStreamingInput(false);
        setIsCancelled(true);
      };

      createdApp.onhostcontextchanged = (next) => {
        setHostContext((prev) => ({ ...prev, ...next }));
      };
    },
  });

  useEffect(() => {
    if (!app || !isConnected) return;
    const initial = app.getHostContext();
    if (initial) {
      setHostContext(initial);
    }
    setHostCapabilities(app.getHostCapabilities());
  }, [app, isConnected]);

  useEffect(() => {
    syncHostContextStyles(hostContext);
  }, [hostContext]);

  const theme = useDocumentTheme();

  const insets = hostContext?.safeAreaInsets;
  const safeAreaStyle: CSSProperties = insets
    ? {
        paddingTop: `${Math.max(0, insets.top)}px`,
        paddingRight: `${Math.max(0, insets.right)}px`,
        paddingBottom: `${Math.max(0, insets.bottom)}px`,
        paddingLeft: `${Math.max(0, insets.left)}px`,
      }
    : {};

  return {
    app,
    isConnected,
    connectionError: error,
    hostContext,
    hostCapabilities,
    supportsServerTools: Boolean(hostCapabilities?.serverTools),
    theme,
    safeAreaStyle,
    data,
    toolArgs,
    isStreamingInput,
    isCancelled,
    toolError,
    noticeText,
    applyToolResult,
  };
}
