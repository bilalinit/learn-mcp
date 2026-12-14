export interface PolicyDocSeed {
  documentId: string;
  title: string;
  content: string;
}

export interface ProductDescriptionSeed {
  sku: string;
  name: string;
  description: string;
}

export const SAMPLE_PRODUCT_DESCRIPTIONS: readonly ProductDescriptionSeed[] = [
  {
    sku: "SKU-101",
    name: "Basmati Rice 25kg",
    description:
      "Aged long-grain aromatic basmati rice packed in 25 kg wholesale sacks for restaurants and grocers.",
  },
  {
    sku: "SKU-102",
    name: "Whole Wheat Flour 50kg",
    description:
      "Stone-milled whole wheat atta flour in 50 kg commercial bakery and retail bags.",
  },
  {
    sku: "SKU-103",
    name: "Refined Sugar 50kg",
    description:
      "Fine crystal refined white cane sugar in moisture-sealed 50 kg bulk bags.",
  },
  {
    sku: "SKU-104",
    name: "Cooking Oil 16L",
    description:
      "Cholesterol-free refined vegetable cooking oil in heavy-duty 16-liter tin canisters.",
  },
  {
    sku: "SKU-105",
    name: "Banaspati Ghee 16kg",
    description:
      "Rich hydrogenated banaspati cooking ghee in 16 kg foodservice and bakery tins.",
  },
  {
    sku: "SKU-106",
    name: "Black Tea Leaf 10kg",
    description:
      "Strong CTC Kenyan-blend black tea leaves in 10 kg bulk cartons for chai shops and canteens.",
  },
  {
    sku: "SKU-107",
    name: "Instant Coffee Case",
    description:
      "Freeze-dried spray-granulated instant coffee jars packed as a 24-jar wholesale case.",
  },
  {
    sku: "SKU-108",
    name: "Mineral Water 24-Pack",
    description:
      "Purified bottled spring mineral water sold in shrink-wrapped cases of twenty-four 500 ml bottles.",
  },
  {
    sku: "SKU-109",
    name: "Corrugated Cartons (50)",
    description:
      "Double-wall corrugated cardboard shipping cartons sold in bundles of 50 flat-packed boxes.",
  },
  {
    sku: "SKU-110",
    name: "Packing Tape Roll (36)",
    description:
      "High-tack clear acrylic BOPP carton sealing tape sold in 36-roll warehouse cases.",
  },
  {
    sku: "SKU-999",
    name: "Cold-Chain Thermal Box",
    description:
      "Insulated cold-chain thermal box engineered for keeping vaccines, biologics, and temperature-sensitive pharmaceuticals chilled during transit.",
  },
];

export const COMPANY_ALPHA_POLICIES: readonly PolicyDocSeed[] = [
  {
    documentId: "discounts.md",
    title: "Sales Discount Policy (Standard Tier)",
    content: [
      "1. New customer opening orders qualify for up to a 15% introductory discount without director approval.",
      "2. Bulk pallet orders of 20 or more cases receive an automatic 10% volume rebate.",
      "3. Seasonal clearance markdowns on dry staples may reach 18% only during the final week of the quarter.",
      "4. Any discount exceeding 15% on a new customer account requires written finance manager approval.",
    ].join("\n"),
  },
  {
    documentId: "returns.md",
    title: "Returns & Damage Policy (Standard Tier)",
    content: [
      "1. Unopened cases in original sealed packaging may be returned within 30 days of delivery for a full credit.",
      "2. Opened items may be returned within 14 days only if unused weight exceeds 80% and a 15% restocking fee applies.",
      "3. Cold-chain thermal boxes and temperature-sensitive goods cannot be returned once the tamper seal is broken.",
      "4. Damaged or leaking canisters reported with photos within 48 hours of delivery qualify for a free replacement.",
    ].join("\n"),
  },
  {
    documentId: "credit-terms.md",
    title: "Credit & Payment Terms (Standard Tier)",
    content: [
      "1. Approved wholesale buyers start on Net 15 invoice payment terms up to a $5,000 credit limit.",
      "2. Accounts with an invoice more than 10 days overdue are placed on automatic order hold until the balance clears.",
      "3. New distributors without three months of order history must pay a 50% advance deposit before dispatch.",
    ].join("\n"),
  },
];

export const COMPANY_BETA_POLICIES: readonly PolicyDocSeed[] = [
  {
    documentId: "discounts.md",
    title: "Sales Discount Policy (Enterprise Strict Cap)",
    content: [
      "1. New customer opening orders are capped at an 8% maximum introductory discount.",
      "2. Enterprise volume orders above 50 cartons qualify for a 6% contract tier rebate.",
      "3. Promotional bundles cannot be combined with any existing contract discount.",
      "4. Discounts above 8% for new customers are strictly prohibited without VP of Sales sign-off.",
    ].join("\n"),
  },
  {
    documentId: "returns.md",
    title: "Returns & Damage Policy (Enterprise Tier)",
    content: [
      "1. Unopened dry goods and packaging cartons may be returned within 45 days for a full invoice credit.",
      "2. Opened items may be returned within 30 days with a 20% inspection and restocking deduction.",
      "3. Leaking oil tins or crushed cartons must be documented on the carrier delivery receipt to claim a refund.",
    ].join("\n"),
  },
  {
    documentId: "credit-terms.md",
    title: "Credit & Payment Terms (Enterprise Tier)",
    content: [
      "1. Verified enterprise accounts receive Net 30 payment terms with a $25,000 rolling credit limit.",
      "2. Late balances past Net 30 accrue a 1.5% monthly finance charge and freeze new shipments after 15 days.",
      "3. First-time enterprise buyers pay cash on delivery (COD) for their initial two shipments.",
    ].join("\n"),
  },
];
