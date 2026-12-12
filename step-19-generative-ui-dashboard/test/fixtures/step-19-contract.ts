const read = ["tools:read"];
const write = ["tools:write"];
const admin = ["tools:write", "tools:admin"];
const destructive = ["tools:write", "tools:destructive"];
const adminDestructive = ["tools:write", "tools:admin", "tools:destructive"];

function contract(properties: string, scopes: string[], destructiveHint = false, idempotentHint = scopes[0] === "tools:read") {
  return {
    properties: properties ? properties.split(" ") : [],
    scopes,
    annotations: {
      readOnlyHint: scopes[0] === "tools:read",
      destructiveHint,
      idempotentHint,
      openWorldHint: false,
    },
  };
}

// The public inventory is independent of the server registration code.
export const expectedTools = {
  add_policy_document: contract("documentId title content confirmationToken confirmText", adminDestructive, true, true),
  add_to_draft: contract("customerId orderDate status items mode", write),
  answer_business_question: contract("question limit includeCancelled", read),
  approve_report: contract("runId", admin),
  bulk_import_orders: contract("csv confirmationToken confirmText", adminDestructive),
  clear_draft: contract("confirmationToken confirmText", destructive, true, true),
  compare_designs: contract("comparison limit includeCancelled", read),
  create_order: contract("customerId orderDate status items", write),
  describe_schema: contract("tableName includeStaging", read),
  find_products: contract("query", read),
  generate_sales_report: contract("reportYear startDate endDate", write),
  get_company_settings: contract("", read),
  get_import_status: contract("importId pendingOnly", read),
  get_report_status: contract("runId month", read),
  get_sales_insights: contract("kind month baselineMonth months", read),
  get_sales_summary: contract("groupBy startDate endDate includeCancelled limit", read),
  invite_member: contract("email role confirmationToken confirmText", admin),
  list_company_members: contract("limit cursor", ["tools:read", "tools:admin"]),
  list_my_companies: contract("", read),
  list_orders: contract("startDate endDate customerId productId status limit cursor", read),
  list_recent_events: contract("limit cursor eventName", read),
  open_order_form: contract("customerId orderDate status", read),
  remove_member: contract("email confirmationToken confirmText", adminDestructive, true),
  search_sales_policy: contract("question", read),
  start_sales_report: contract("reportYear", write),
  submit_draft: contract("customerId orderDate status confirmationToken confirmText", destructive, true, true),
  update_company_playbook: contract("salesTargets productTerms signOffSteps", admin, false, true),
  update_company_settings: contract("currency fiscalYearStart salesThreshold", admin, false, true),
  view_draft: contract("", read),
  who_am_i: contract("", read),
};

// Required keys as advertised by the JSON Schema input view. Zod defaults are optional inputs.
export const requiredInputs: Partial<Record<keyof typeof expectedTools, readonly string[]>> = {
  add_policy_document: ["documentId", "title", "content"],
  answer_business_question: ["question"],
  approve_report: ["runId"],
  bulk_import_orders: ["csv"],
  compare_designs: ["comparison"],
  create_order: ["customerId", "items"],
  find_products: ["query"],
  get_sales_insights: ["kind", "month"],
  get_sales_summary: ["groupBy"],
  invite_member: ["email"],
  remove_member: ["email"],
  search_sales_policy: ["question"],
  start_sales_report: ["reportYear"],
};

