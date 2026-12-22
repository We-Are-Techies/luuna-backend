export function balances(
  rows: { totalStock: number; reservedStock: number }[],
) {
  const stock = rows.reduce((sum, row) => sum + row.totalStock, 0);
  const reservedStock = rows.reduce((sum, row) => sum + row.reservedStock, 0);
  return { stock, reservedStock, availableStock: stock - reservedStock };
}
