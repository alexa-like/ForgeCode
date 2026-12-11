export function calculateRunwayMonths(reserve, monthlyBurn) {
  if (monthlyBurn <= 0) {
    return 0;
  }
  return Math.max(0, reserve / monthlyBurn);
}

export function formatCurrency(value) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}
