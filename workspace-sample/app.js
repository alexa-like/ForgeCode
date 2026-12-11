import { calculateRunwayMonths, formatCurrency } from "./calculator.js";

const expenses = [
  { name: "Local Workstation & Hardware", amount: 1400 },
  { name: "Domain & DNS Registry", amount: 150 },
  { name: "Contractor Stipend", amount: 2300 },
  { name: "Testing & QA Buffer", amount: 1000 },
];

let reserveBalance = 58200;

function renderDashboard() {
  const totalBurn = expenses.reduce((sum, item) => sum + item.amount, 0);
  const runway = calculateRunwayMonths(reserveBalance, totalBurn);

  document.getElementById("burn-value").textContent = formatCurrency(totalBurn);
  document.getElementById("reserve-value").textContent = formatCurrency(reserveBalance);
  document.getElementById("runway-value").textContent = `${runway.toFixed(1)} mo`;

  const list = document.getElementById("allocation-list");
  list.innerHTML = "";

  for (const item of expenses) {
    const row = document.createElement("div");
    row.className = "row";

    const nameSpan = document.createElement("span");
    nameSpan.textContent = item.name;

    const amountSpan = document.createElement("strong");
    amountSpan.textContent = formatCurrency(item.amount);

    row.appendChild(nameSpan);
    row.appendChild(amountSpan);
    list.appendChild(row);
  }
}

document.getElementById("recalc-btn")?.addEventListener("click", () => {
  reserveBalance += 4850;
  console.log("Recalculated reserve balance:", reserveBalance);
  renderDashboard();
});

renderDashboard();
