import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { CreditCard, Wallet, X, Loader2, Printer } from 'lucide-react';

import DataTable, {
  type DataTableColumn,
} from './organisms/DataTable';
import Modal from './molecules/Modal';

import {
  useSalesQuery,
  useRegisterCustomerPayment,
  type CustomerPaymentMethod,
  type RegisterCustomerPaymentPayload,
  type RegisterCustomerPaymentResponse,
} from '../hooks/queries/useSaleQueries';
import { useExchangeRateQuery } from '../hooks/queries/useExchangeRateQueries';

const PAGE_SIZE = 10;

type ReceivableTab = 'pending' | 'completed';

type ReceivableSale = NonNullable<
  ReturnType<typeof useSalesQuery>['data']
>['sales'][number];

const PAYMENT_METHODS: CustomerPaymentMethod[] = [
  'Efectivo',
  'Divisas',
  'Tarjeta',
  'Pago Movil',
  'Transferencia',
  'Zelle',
  'BIOPAGO',
];

function formatUSD(value: string | undefined): string {
  const amount = Number(value ?? '0');

  if (!Number.isFinite(amount)) return '$0.00';

  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function getCustomerName(
  customer: { name?: string } | string | null | undefined,
): string {
  if (!customer) return 'Cliente no disponible';

  if (typeof customer === 'string') return 'Cliente registrado';

  return customer.name || 'Cliente sin nombre';
}

function getPaymentError(error: unknown): string {
  if (isAxiosError<{ message?: string }>(error)) {
    return (
      error.response?.data?.message ??
      'No se pudo registrar el abono. Intenta nuevamente.'
    );
  }

  return error instanceof Error
    ? error.message
    : 'Ocurrió un error inesperado.';
}

export default function ReceivablesManager() {
  const [activeTab, setActiveTab] = useState<ReceivableTab>('pending');
  const [page, setPage] = useState(1);
  const [selectedSale, setSelectedSale] =
    useState<ReceivableSale | null>(null);

  const [amountReceived, setAmountReceived] = useState('');
  const [currency, setCurrency] = useState<'USD' | 'VES'>('USD');
  const [paymentMethod, setPaymentMethod] =
    useState<CustomerPaymentMethod>('Efectivo');
  const [paymentError, setPaymentError] = useState('');

  const pendingPaymentRef =
    useRef<RegisterCustomerPaymentPayload | null>(null);

  const receiptPrintRef = useRef<HTMLDivElement | null>(null);

  const [hasUncertainPayment, setHasUncertainPayment] =
    useState(false);
  const [paymentReceipt, setPaymentReceipt] = useState<{
    response: RegisterCustomerPaymentResponse;
    customerName: string;
  } | null>(null);

  const salesQuery = useSalesQuery({
    page,
    limit: PAGE_SIZE,
    status: activeTab,
    is_credit_sale: true,
  });

  const paymentMutation = useRegisterCustomerPayment();
  const exchangeRateQuery = useExchangeRateQuery();

  const sales = salesQuery.data?.sales ?? [];
  const total = salesQuery.data?.total ?? 0;
  const totalPages = salesQuery.data?.totalPages ?? 1;

  const isPaymentPending = paymentMutation.isPending;

  const handleTabChange = (tab: ReceivableTab) => {
    if (hasUncertainPayment || isPaymentPending) return;
    setActiveTab(tab);
    setPage(1);
    setSelectedSale(null);
    setPaymentError('');
  };

  const openPaymentModal = (sale: ReceivableSale) => {
    if (hasUncertainPayment || isPaymentPending) return;
    setSelectedSale(sale);
    setAmountReceived('');
    setCurrency('USD');
    setPaymentMethod('Efectivo');
    setPaymentError('');
  };

  const closePaymentModal = () => {
    if (isPaymentPending || hasUncertainPayment) return;

    setSelectedSale(null);
    setAmountReceived('');
    setPaymentError('');
  };

  const handleRegisterPayment = async (
    event: React.FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();

    if (!selectedSale || isPaymentPending) return;

    let payload = pendingPaymentRef.current;

    if (!payload) {
      const rawAmount = amountReceived.trim();
      let normalizedAmount = rawAmount;

      if (currency === 'VES') {
        const venezuelanFormat = /^\d{1,3}(?:\.\d{3})*,\d{2}$/;

        if (!venezuelanFormat.test(rawAmount)) {
          setPaymentError(
            'Ingresa un importe en formato venezolano. Ejemplo: 10.123,56.',
          );
          return;
        }

        normalizedAmount = rawAmount
          .replace(/\./g, '')
          .replace(',', '.');
      } else {
        if (
          !/^\d+(\.\d{1,2})?$/.test(rawAmount) ||
          !/[1-9]/.test(rawAmount)
        ) {
          setPaymentError(
            'Ingresa un importe mayor que cero con máximo dos decimales.',
          );
          return;
        }
      }

      if (!/[1-9]/.test(normalizedAmount)) {
        setPaymentError('El importe debe ser mayor que cero.');
        return;
      }

      setPaymentError('');

      try {
        let exchangeRate: string | undefined;
        const exchangeRateType =
          currency === 'VES' ? 'COMERCIAL' : 'NO_APLICA';

        if (currency === 'VES') {
          const rateResult = await exchangeRateQuery.refetch();

          if (rateResult.error) throw rateResult.error;

          if (
            !rateResult.data ||
            !rateResult.data.is_manual_override
          ) {
            throw new Error(
              'No existe una tasa comercial vigente. Actualiza la tasa antes de registrar el abono.',
            );
          }

          exchangeRate = rateResult.data.rate;
        }

        payload = {
          saleId: selectedSale._id,
          amountReceived: normalizedAmount,
          currency,
          paymentMethod,
          exchangeRate,
          exchangeRateType,
          idempotencyKey: crypto.randomUUID(),
        };

        pendingPaymentRef.current = payload;
      } catch (error: unknown) {
        setPaymentError(getPaymentError(error));
        return;
      }
    }

    try {
      const response = await paymentMutation.mutateAsync(payload);

      setPaymentReceipt({
        response,
        customerName: getCustomerName(selectedSale.customer_id),
      });

      pendingPaymentRef.current = null;
      setHasUncertainPayment(false);
      setSelectedSale(null);
      setAmountReceived('');
      setPaymentError('');
    } catch (error: unknown) {
      const uncertain =
        !isAxiosError(error) ||
        !error.response ||
        error.response.status === 408 ||
        error.response.status >= 500;

      if (uncertain) {
        setHasUncertainPayment(true);
        setPaymentError(
          'No se pudo confirmar el resultado del abono. Reintenta sin modificar los datos.',
        );
      } else {
        pendingPaymentRef.current = null;
        setHasUncertainPayment(false);
        setPaymentError(getPaymentError(error));
      }
    }
  };

  const columns: DataTableColumn<ReceivableSale>[] = [
    {
      key: 'customer_id',
      label: 'Cliente',
      render: (_value, sale) => (
        <span className="font-medium text-white">
          {getCustomerName(sale.customer_id)}
        </span>
      ),
    },
    {
      key: 'createdAt',
      label: 'Fecha',
      render: (_value, sale) =>
        new Date(sale.createdAt).toLocaleDateString('es-VE'),
    },
    {
      key: 'total_amount',
      label: 'Total',
      render: (_value, sale) => formatUSD(sale.total_amount),
    },
    {
      key: 'paid_amount',
      label: 'Abonado',
      render: (_value, sale) => formatUSD(sale.paid_amount),
    },
    {
      key: 'employee_name_snapshot',
      label: 'Vendedor',
      render: (_value, sale) =>
        sale.employee_name_snapshot?.trim() || 'No disponible',
    },
    {
      key: 'commission_percentage_snapshot',
      label: 'Comisión',
      render: (_value, sale) => {
        const percentage = sale.commission_percentage_snapshot?.trim();

        return percentage ? `${percentage}%` : 'No disponible';
      },
    },
    {
      key: 'remaining_balance',
      label: 'Saldo pendiente',
      render: (_value, sale) => (
        <span
          className={
            activeTab === 'pending'
              ? 'font-semibold text-amber-400'
              : 'font-semibold text-emerald-400'
          }
        >
          {formatUSD(sale.remaining_balance)}
        </span>
      ),
    },
    {
      key: '__display_actions',
      label: 'Acciones',
      display: true,
      render: (_value, sale) =>
        activeTab === 'pending' ? (
          <button
            type="button"
            onClick={() => openPaymentModal(sale)}
            disabled={isPaymentPending || hasUncertainPayment}
            className="px-3 py-2 rounded-lg bg-orange-500/15 disabled:opacity-50 text-orange-400 hover:bg-orange-500/25 transition-colors text-sm font-medium"
          >
            Registrar abono
          </button>
        ) : null,
    },
  ];

  const handlePrintReceipt = () => {
    const receiptElement = receiptPrintRef.current;
    if (!receiptElement) return;

    const iframe = document.createElement('iframe');

    iframe.setAttribute(
      'style',
      'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;',
    );

    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;

    if (!doc) {
      document.body.removeChild(iframe);
      return;
    }

    const styleTags = Array.from(
      document.querySelectorAll('style, link[rel="stylesheet"]'),
    )
      .map((tag) => tag.outerHTML)
      .join('\n');

    doc.open();
    doc.write(`
    <!DOCTYPE html>
    <html lang="es">
      <head>
        <meta charset="UTF-8">
        <title>Comprobante de abono</title>
        ${styleTags}
        <style>
          @page {
            size: A4 portrait;
            margin: 15mm;
          }

          *, *::before, *::after {
            box-sizing: border-box;
          }

          html, body {
            margin: 0;
            padding: 0;
            background: #fff !important;
            color: #111827 !important;
            font-family: Arial, sans-serif;
          }

          .receipt-print-content {
            width: 100%;
            padding: 20px;
            background: #fff !important;
            color: #111827 !important;
          }

          .receipt-print-content * {
            color: #111827 !important;
            background-color: transparent !important;
            border-color: #d1d5db !important;
          }

          .receipt-print-content .receipt-amount {
            font-size: 28px;
            font-weight: 700;
          }
        </style>
      </head>
      <body>
        <div class="receipt-print-content">
          ${receiptElement.innerHTML}
        </div>
      </body>
    </html>
  `);
    doc.close();

    window.setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch (error) {
        console.error('Error al imprimir comprobante de abono:', error);
      } finally {
        window.setTimeout(() => {
          if (document.body.contains(iframe)) {
            document.body.removeChild(iframe);
          }
        }, 1500);
      }
    }, 250);
  };

  return (
    <section
      className="p-4 sm:p-6 lg:p-8 space-y-6 text-white max-w-7xl mx-auto"
      aria-labelledby="receivables-heading"
    >
      <header>
        <h1
          id="receivables-heading"
          className="flex items-center gap-3 text-2xl font-bold"
        >
          <Wallet className="text-orange-400" size={28} />
          Cuentas por Cobrar
        </h1>

        <p className="mt-1 text-sm text-gray-400">
          Consulta las ventas a crédito y controla sus saldos.
        </p>
      </header>

      <div
        className="flex flex-wrap gap-3"
        role="tablist"
        aria-label="Estado de las cuentas por cobrar"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'pending'}
          onClick={() => handleTabChange('pending')}
          className={`px-5 py-3 rounded-xl text-sm font-medium transition-colors ${activeTab === 'pending'
            ? 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
            : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10'
            }`}
        >
          Pendientes
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'completed'}
          onClick={() => handleTabChange('completed')}
          className={`px-5 py-3 rounded-xl text-sm font-medium transition-colors ${activeTab === 'completed'
            ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
            : 'bg-white/5 text-gray-400 border border-white/10 hover:bg-white/10'
            }`}
        >
          Saldadas
        </button>
      </div>

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-gray-400">
          <CreditCard size={16} />
          {total} {total === 1 ? 'venta' : 'ventas'}
        </div>
      </div>

      {salesQuery.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4"
        >
          <p className="text-sm text-red-300">
            No se pudieron actualizar las cuentas por cobrar.
            {sales.length > 0 &&
              ' Se muestran los datos anteriores, que podrían estar desactualizados.'}
          </p>

          <button
            type="button"
            onClick={() => void salesQuery.refetch()}
            disabled={salesQuery.isFetching}
            className="rounded-lg border border-red-400/30 px-3 py-2 text-sm font-medium text-red-300 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {salesQuery.isFetching ? 'Reintentando…' : 'Reintentar'}
          </button>
        </div>
      )}

      <DataTable
        columns={columns}
        data={sales}
        isLoading={salesQuery.isLoading}
        emptyMessage={
          activeTab === 'pending'
            ? 'No hay cuentas pendientes.'
            : 'No hay cuentas saldadas.'
        }
        emptyDetail="Las ventas a crédito aparecerán aquí."
        currentPage={page}
        totalPages={totalPages}
        onPageChange={setPage}
        getRowKey={(sale) => sale._id}
      />

      <Modal
        isOpen={Boolean(selectedSale)}
        onClose={
          isPaymentPending || hasUncertainPayment
            ? () => { }
            : closePaymentModal
        }
        title="Registrar abono"
        icon={<CreditCard className="text-orange-400" size={22} />}
      >
        {selectedSale && (
          <form onSubmit={handleRegisterPayment} className="space-y-5">
            <div className="rounded-xl bg-white/5 border border-white/10 p-4 space-y-2">
              <p className="text-sm text-gray-400">Cliente</p>
              <p className="font-semibold">
                {getCustomerName(selectedSale.customer_id)}
              </p>

              <div className="flex justify-between gap-4 pt-2">
                <span className="text-sm text-gray-400">
                  Saldo pendiente
                </span>
                <span className="font-bold text-amber-400">
                  {formatUSD(selectedSale.remaining_balance)}
                </span>
              </div>
            </div>

            <div>
              <label
                htmlFor="payment-amount"
                className="block text-sm font-medium text-gray-300 mb-2"
              >
                Importe recibido
              </label>
              <input
                id="payment-amount"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                value={amountReceived}
                onChange={(event) =>
                  setAmountReceived(event.target.value)
                }
                placeholder={currency === 'VES' ? '0,00' : '0.00'}
                disabled={isPaymentPending || hasUncertainPayment}
                className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-3 text-white outline-none focus:border-orange-400 disabled:opacity-50"
              />
            </div>

            <div>
              <label
                htmlFor="payment-currency"
                className="block text-sm font-medium text-gray-300 mb-2"
              >
                Moneda recibida
              </label>
              <select
                id="payment-currency"
                value={currency}
                onChange={(event) =>
                  setCurrency(event.target.value as 'USD' | 'VES')
                }
                disabled={isPaymentPending || hasUncertainPayment}
                className="w-full rounded-lg bg-[#252532] border border-white/10 px-4 py-3 text-white outline-none focus:border-orange-400"
              >
                <option value="USD">Dólares (USD)</option>
                <option value="VES">Bolívares (VES)</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="payment-method"
                className="block text-sm font-medium text-gray-300 mb-2"
              >
                Método de pago
              </label>
              <select
                id="payment-method"
                value={paymentMethod}
                onChange={(event) =>
                  setPaymentMethod(
                    event.target.value as CustomerPaymentMethod,
                  )
                }
                disabled={isPaymentPending || hasUncertainPayment}
                className="w-full rounded-lg bg-[#252532] border border-white/10 px-4 py-3 text-white outline-none focus:border-orange-400"
              >
                {PAYMENT_METHODS.map((method) => (
                  <option key={method} value={method}>
                    {method}
                  </option>
                ))}
              </select>
            </div>

            {currency === 'VES' && (
              <p className="text-sm text-gray-400">
                Se utilizará la tasa comercial vigente. La tasa será
                verificada nuevamente por el servidor al registrar el pago.
              </p>
            )}

            {paymentError && (
              <p
                role="alert"
                className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400"
              >
                {paymentError}
              </p>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={closePaymentModal}
                disabled={isPaymentPending || hasUncertainPayment}
                className="px-4 py-2 rounded-lg border border-white/10 text-gray-300 hover:bg-white/5 disabled:opacity-50"
              >
                Cancelar
              </button>

              <button
                type="submit"
                disabled={isPaymentPending}
                className="flex items-center gap-2 px-4 py-2 rounded-lg bg-orange-500 text-white font-semibold hover:bg-orange-600 disabled:opacity-50"
              >
                {isPaymentPending ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    Registrando...
                  </>
                ) : (
                  hasUncertainPayment
                    ? 'Reintentar abono'
                    : 'Confirmar abono'
                )}
              </button>
            </div>
          </form>
        )}
      </Modal>

      <Modal
        isOpen={Boolean(paymentReceipt)}
        onClose={() => setPaymentReceipt(null)}
        title="Comprobante de abono"
        icon={<CreditCard className="text-white" size={22} />}
      >
        {paymentReceipt && (
          <div className="space-y-5">
            <div ref={receiptPrintRef} className="space-y-5">
              {paymentReceipt.response.isDuplicate && (
                <div
                  role="status"
                  className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-white"
                >
                  Este abono ya estaba registrado. Se recuperó su confirmación; no se creó otro pago.
                </div>
              )}

              <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-4 text-center">
                <p className="text-sm text-white">
                  {paymentReceipt.response.isDuplicate
                    ? 'Abono previamente registrado'
                    : 'Abono confirmado'}
                </p>
                <p className="mt-1 text-2xl font-bold text-white receipt-amount">
                  {formatUSD(paymentReceipt.response.payment.amount_applied_usd)}
                </p>
                <p className="text-xs text-white">
                  Aplicado a la deuda en USD
                </p>
              </div>

              <div className="space-y-3 text-sm">
                <div className="flex justify-between gap-4">
                  <span className="text-white">Cliente</span>
                  <span className="text-right font-medium text-white">
                    {paymentReceipt.customerName}
                  </span>
                </div>

                <div className="flex justify-between gap-4">
                  <span className="text-white">Referencia</span>
                  <span className="text-right font-mono text-xs text-white">
                    {paymentReceipt.response.payment._id}
                  </span>
                </div>

                <div className="flex justify-between gap-4">
                  <span className="text-white">Fecha</span>
                  <span className="text-right text-white">
                    {new Date(paymentReceipt.response.payment.date).toLocaleString('es-VE')}
                  </span>
                </div>

                <div className="flex justify-between gap-4">
                  <span className="text-white">Importe recibido</span>
                  <span className="text-right font-semibold text-white">
                    {new Intl.NumberFormat('es-VE', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }).format(Number(paymentReceipt.response.payment.amount_received))}
                    {' '}
                    {paymentReceipt.response.payment.currency}
                  </span>
                </div>

                <div className="flex justify-between gap-4">
                  <span className="text-white">Método de pago</span>
                  <span className="text-right text-white">
                    {paymentReceipt.response.payment.payment_method}
                  </span>
                </div>

                <div className="space-y-2 border-t border-white/10 pt-3">
                  <div className="flex justify-between gap-4">
                    <span className="text-white">Base del abono</span>
                    <span className="text-right text-white">
                      {formatUSD(paymentReceipt.response.payment.amount_applied_usd)}
                    </span>
                  </div>

                  <div className="flex justify-between gap-4">
                    <span className="text-white">Porcentaje de comisión</span>
                    <span className="text-right text-white">
                      {paymentReceipt.response.commission.percentage}%
                    </span>
                  </div>

                  <div className="flex justify-between gap-4">
                    <span className="font-semibold text-white">Comisión generada</span>
                    <span className="text-right font-bold text-emerald-400">
                      {formatUSD(paymentReceipt.response.commission.amountUSD)}
                    </span>
                  </div>
                </div>

                {paymentReceipt.response.payment.currency === 'VES' && (
                  <>
                    <div className="flex justify-between gap-4">
                      <span className="text-white">Tasa aplicada</span>
                      <span className="text-right text-white">
                        {paymentReceipt.response.payment.exchange_rate ?? 'No disponible'} Bs/USD
                      </span>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span className="text-white">Tipo de tasa</span>
                      <span className="text-right text-white">
                        {paymentReceipt.response.payment.exchange_rate_type}
                      </span>
                    </div>
                  </>
                )}
              </div>

              <div className="flex justify-between gap-4 border-t border-white/10 pt-4">
                <span className="font-medium text-white">
                  Saldo pendiente
                </span>
                <span className="font-bold text-white">
                  {formatUSD(paymentReceipt.response.remainingBalance)}
                </span>
              </div>

            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={handlePrintReceipt}
                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-700"
              >
                <Printer size={16} />
                Imprimir
              </button>
              <button
                type="button"
                onClick={() => setPaymentReceipt(null)}
                className="flex items-center gap-2 rounded-lg bg-white/10 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/15"
              >
                <X size={16} />
                Cerrar comprobante
              </button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
