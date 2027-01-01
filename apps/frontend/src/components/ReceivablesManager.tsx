import { useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { CreditCard, Wallet, X, Loader2, Printer, History, } from 'lucide-react';
import Big from 'big.js';
import DataTable, {
  type DataTableColumn,
} from './organisms/DataTable';
import Modal from './molecules/Modal';
import Pagination from './molecules/Pagination';
import Spinner from './atoms/Spinner';
import EmptyState from './molecules/EmptyState';

import {
  useSalesQuery,
  useRegisterCustomerPayment,
  useCustomerPaymentHistory,
  type CustomerPaymentHistoryItem,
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

function getHistoricalCommissionRate(
  payment: CustomerPaymentHistoryItem,
): string | null {
  const rate =
    payment.commissionExchangeRate ??
    (payment.currency === 'VES' ? payment.exchangeRate : null);

  if (rate === null || rate.trim() === '') return null;

  try {
    return new Big(rate).gt(0) ? rate : null;
  } catch {
    return null;
  }
}

function formatVES(value: string): string {
  const amount = Number(value);

  if (!Number.isFinite(amount)) return 'Bs. 0,00';

  return `Bs. ${new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount)}`;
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
  const [paymentReference, setPaymentReference] = useState('');
  const [currency, setCurrency] = useState<'USD' | 'VES'>('USD');
  const [paymentMethod, setPaymentMethod] =
    useState<CustomerPaymentMethod>('Efectivo');
  const [paymentError, setPaymentError] = useState('');

  const pendingPaymentRef =
    useRef<RegisterCustomerPaymentPayload | null>(null);

  const receiptPrintRef = useRef<HTMLDivElement | null>(null);
  const historyPrintRef = useRef<HTMLDivElement | null>(null);

  const [hasUncertainPayment, setHasUncertainPayment] =
    useState(false);
  const [paymentReceipt, setPaymentReceipt] = useState<{
    response: RegisterCustomerPaymentResponse;
    customerName: string;
  } | null>(null);

  const [historySale, setHistorySale] =
    useState<ReceivableSale | null>(null);

  const paymentHistoryQuery = useCustomerPaymentHistory(
    historySale?._id ?? null,
  );

  const paymentHistory = paymentHistoryQuery.data ?? [];

  const commissionPayments = paymentHistory.filter(
    (
      payment,
    ): payment is typeof payment & {
      commission: NonNullable<typeof payment.commission>;
    } => payment.commission != null,
  );

  const totalCommissionUSD = commissionPayments.reduce(
    (total, payment) =>
      total.plus(payment.commission.amountUSD),
    new Big(0),
  );

  const hasMissingHistoricalRate = commissionPayments.some(
    (payment) => getHistoricalCommissionRate(payment) === null,
  );

  const totalCommissionVES = hasMissingHistoricalRate
    ? null
    : commissionPayments.reduce((total, payment) => {
      const rate = getHistoricalCommissionRate(payment);

      if (rate === null || payment.commission == null) return total;

      const commissionVES = new Big(payment.commission.amountUSD)
        .times(rate)
        .round(2, Big.roundHalfUp);

      return total.plus(commissionVES);
    }, new Big(0));

  const requiresPaymentReference =
    currency === 'VES' &&
    (paymentMethod === 'Transferencia' ||
      paymentMethod === 'Pago Movil'
    );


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
    setPaymentReference('');
  };

  const closePaymentModal = () => {
    if (isPaymentPending || hasUncertainPayment) return;

    setSelectedSale(null);
    setAmountReceived('');
    setPaymentReference('');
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

      if (requiresPaymentReference) {
        const normalizedReference = paymentReference.trim();

        if (!normalizedReference) {
          setPaymentError(
            'Debes ingresar la referencia de la transferencia o Pago Móvil.',
          );
          return;
        }

        if (normalizedReference.length > 100) {
          setPaymentError(
            'La referencia no puede superar 100 caracteres.',
          );
          return;
        }
      }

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
          ...(requiresPaymentReference
            ? { paymentReference: paymentReference.trim() }
            : {}),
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
      className: 'hidden sm:table-cell',
      headerClassName: 'hidden sm:table-cell',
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
      className: 'hidden sm:table-cell',
      headerClassName: 'hidden sm:table-cell',
      render: (_value, sale) =>
        sale.employee_name_snapshot?.trim() || 'No disponible',
    },
    {
      key: 'commission_percentage_snapshot',
      label: 'Comisión',
      className: 'hidden sm:table-cell',
      headerClassName: 'hidden sm:table-cell',
      render: (_value, sale) => {
        const percentage = sale.commission_percentage_snapshot?.trim();
        return percentage !== undefined && percentage !== ''
          ? `${percentage}%`
          : 'No disponible';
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
      className: 'whitespace-nowrap',
      headerClassName: 'whitespace-nowrap',
      render: (_value, sale) => (
        <div className="inline-flex flex-row flex-nowrap items-center gap-1.5 sm:gap-2">
          {activeTab === 'pending' && (
            <button
              type="button"
              onClick={() => openPaymentModal(sale)}
              disabled={isPaymentPending || hasUncertainPayment}
              title="Registrar abono"
              aria-label="Registrar abono"
              className="
          inline-flex h-10 w-10 sm:h-11 sm:w-11 shrink-0
          items-center justify-center
          rounded-xl
          bg-orange-500/15 text-orange-400
          border border-orange-500/20
          hover:bg-orange-500 hover:text-white
          disabled:opacity-40 disabled:cursor-not-allowed
          transition-all duration-200
          active:scale-95
          focus-visible:outline-none
          focus-visible:ring-2 focus-visible:ring-orange-400
        "
            >
              <Wallet size={20} strokeWidth={2} />
            </button>
          )}

          <button
            type="button"
            onClick={() => setHistorySale(sale)}
            title="Historial"
            aria-label="Historial"
            className="
        inline-flex h-10 w-10 sm:h-11 sm:w-11 shrink-0
        items-center justify-center
        rounded-xl
        bg-slate-500/10 text-slate-400
        border border-slate-500/20
        hover:bg-slate-500/20 hover:text-white
        transition-all duration-200
        active:scale-95
        focus-visible:outline-none
        focus-visible:ring-2 focus-visible:ring-slate-400
      "
          >
            <History size={20} strokeWidth={2} />
          </button>
        </div>
      ),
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


  const handlePrintCommissionHistory = () => {
    const historyElement = historyPrintRef.current;

    if (
      !historyElement ||
      paymentHistoryQuery.isLoading ||
      paymentHistoryQuery.isError
    ) {
      return;
    }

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
          <title>Historial de comisiones</title>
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
              font-size: 12px;
            }

            .history-print-content {
              width: 100%;
              padding: 12px;
              background: #fff !important;
              color: #111827 !important;
            }

            .history-print-content * {
              color: #111827 !important;
              background-color: transparent !important;
              border-color: #d1d5db !important;
              break-inside: avoid;
            }

            .history-print-actions {
              display: none !important;
            }

            .history-print-content article {
              margin-bottom: 12px;
            }

            .history-print-content p {
              overflow-wrap: anywhere;
            }
          </style>
        </head>
        <body>
          <main class="history-print-content">
            <h1>Historial de comisiones</h1>
            ${historyElement.innerHTML}
          </main>
        </body>
      </html>
    `);

    doc.close();

    window.setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch (error) {
        console.error(
          'Error al imprimir historial de comisiones:',
          error,
        );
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

      {/* Vista escritorio */}
      <div className="hidden sm:block" data-testid="desktop-receivables" >
        <DataTable
          columns={columns}
          data={sales}
          isLoading={salesQuery.isLoading}
          maxHeight={560}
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
      </div>

      {/* Vista móvil */}
      <div className="sm:hidden space-y-3" data-testid="mobile-receivables">
        {salesQuery.isLoading ? (
          <div className="flex justify-center rounded-2xl border border-white/10 bg-[#1a1a24] p-10">
            <Spinner size="lg" />
          </div>
        ) : sales.length === 0 ? (
          <div className="rounded-2xl border border-white/10 bg-[#1a1a24]">
            <EmptyState
              message={
                activeTab === 'pending'
                  ? 'No hay cuentas pendientes.'
                  : 'No hay cuentas saldadas.'
              }
              detail="Las ventas a crédito aparecerán aquí."
              icon={<CreditCard size={28} />}
            />
          </div>
        ) : (
          sales.map((sale) => {
            const percentage = sale.commission_percentage_snapshot?.trim();

            return (
              <article
                key={sale._id}
                className="rounded-2xl border border-white/10 bg-[#1a1a24] p-4 space-y-4"
              >
                {/* Cliente */}
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs text-gray-500 mb-1">Cliente</p>
                    <h3 className="font-semibold text-white break-words">
                      {getCustomerName(sale.customer_id)}
                    </h3>
                  </div>

                  <span className="shrink-0 text-xs text-gray-400">
                    {new Date(sale.createdAt).toLocaleDateString('es-VE')}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-xl bg-white/[0.03] p-3">
                    <p className="text-xs text-gray-500 mb-1">Total</p>
                    <p className="text-sm font-semibold text-white">
                      {formatUSD(sale.total_amount)}
                    </p>
                  </div>

                  <div className="rounded-xl bg-white/[0.03] p-3">
                    <p className="text-xs text-gray-500 mb-1">Abonado</p>
                    <p className="text-sm font-semibold text-white">
                      {formatUSD(sale.paid_amount)}
                    </p>
                  </div>

                  <div className="rounded-xl bg-white/[0.03] p-3">
                    <p className="text-xs text-gray-500 mb-1">Vendedor</p>
                    <p className="text-sm font-medium text-white break-words">
                      {sale.employee_name_snapshot?.trim() || 'No disponible'}
                    </p>
                  </div>

                  <div className="rounded-xl bg-white/[0.03] p-3">
                    <p className="text-xs text-gray-500 mb-1">Comisión</p>
                    <p className="text-sm font-medium text-white">
                      {percentage ? `${percentage}%` : 'No disponible'}
                    </p>
                  </div>
                </div>

                {/* Saldo */}
                <div className="flex items-center justify-between gap-3 border-t border-white/10 pt-3">
                  <span className="text-sm text-gray-400">
                    Saldo pendiente
                  </span>

                  <span
                    className={`text-base font-bold ${activeTab === 'pending'
                        ? 'text-amber-400'
                        : 'text-emerald-400'
                      }`}
                  >
                    {formatUSD(sale.remaining_balance)}
                  </span>
                </div>

                {/* Acciones */}
                <div className="flex items-center justify-end gap-2 border-t border-white/10 pt-3">
                  {activeTab === 'pending' && (
                    <button
                      type="button"
                      onClick={() => openPaymentModal(sale)}
                      disabled={isPaymentPending || hasUncertainPayment}
                      aria-label="Registrar abono"
                      title="Registrar abono"
                      className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-orange-500/15 text-orange-400 border border-orange-500/20 hover:bg-orange-500 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    >
                      <Wallet size={20} />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setHistorySale(sale)}
                    aria-label="Historial"
                    title="Historial"
                    className="inline-flex h-11 w-11 items-center justify-center rounded-xl bg-slate-500/10 text-slate-400 border border-slate-500/20 hover:bg-slate-500/20 hover:text-white transition-colors"
                  >
                    <History size={20} />
                  </button>
                </div>
              </article>
            );
          })
        )}

        {!salesQuery.isLoading && sales.length > 0 && (
          <Pagination
            currentPage={page}
            totalPages={totalPages}
            onPageChange={setPage}
          />
        )}
      </div>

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
            {requiresPaymentReference && (
              <div>
                <label
                  htmlFor="payment-reference"
                  className="block text-sm font-medium text-gray-300 mb-2"
                >
                  Referencia bancaria
                </label>

                <input
                  id="payment-reference"
                  type="text"
                  value={paymentReference}
                  onChange={(event) =>
                    setPaymentReference(event.target.value)
                  }
                  maxLength={100}
                  autoComplete="off"
                  placeholder="Ingresa el número de referencia"
                  disabled={isPaymentPending || hasUncertainPayment}
                  className="w-full rounded-lg bg-white/5 border border-white/10 px-4 py-3 text-white outline-none focus:border-orange-400 disabled:opacity-50"
                />
              </div>
            )}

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
      <Modal
        isOpen={Boolean(historySale)}
        onClose={() => setHistorySale(null)}
        title="Historial de comisiones"
        icon={<History className="text-white" size={22} />}
        className="max-w-3xl"
      >
        {historySale && (
          <div
            ref={historyPrintRef}
            className="space-y-5">
            <div className="rounded-xl border border-white/10 bg-white/5 p-4">
              <p className="text-xs text-gray-400">Vendedor</p>
              <p className="font-semibold text-white">
                {historySale.employee_name_snapshot?.trim() || 'No disponible'}
              </p>

              <div className="mt-3">
                <p className="text-xs text-gray-400">
                  Porcentaje congelado en la venta
                </p>
                <p className="font-semibold text-white">
                  {historySale.commission_percentage_snapshot != null
                    ? `${historySale.commission_percentage_snapshot}%`
                    : 'No disponible'}
                </p>
              </div>
            </div>

            {paymentHistoryQuery.isLoading && (
              <div className="flex items-center justify-center gap-2 py-8 text-gray-400">
                <Loader2 className="animate-spin" size={18} />
                Consultando historial...
              </div>
            )}

            {paymentHistoryQuery.isError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
                No se pudo cargar el historial de pagos y comisiones.
                <button
                  type="button"
                  onClick={() => void paymentHistoryQuery.refetch()}
                  className="ml-2 underline font-semibold"
                >
                  Reintentar
                </button>
              </div>
            )}

            {!paymentHistoryQuery.isLoading &&
              !paymentHistoryQuery.isError &&
              paymentHistory.length === 0 && (
                <p className="py-8 text-center text-sm text-gray-400">
                  Esta venta todavía no tiene abonos registrados.
                </p>
              )}

            {!paymentHistoryQuery.isLoading &&
              !paymentHistoryQuery.isError &&
              paymentHistory.length > 0 && (
                <>
                  <div className="space-y-3">
                    {paymentHistory.map((payment) => {
                      const historicalRate = getHistoricalCommissionRate(payment);

                      const commissionVES =
                        payment.commission && historicalRate !== null
                          ? new Big(payment.commission.amountUSD)
                            .times(historicalRate)
                            .toFixed(2, Big.roundHalfUp)
                          : null;

                      const requiresReference =
                        payment.currency === 'VES' &&
                        (payment.paymentMethod === 'Transferencia' ||
                          payment.paymentMethod === 'Pago Movil');

                      return (
                        <article
                          key={payment.id}
                          className="rounded-xl border border-white/10 bg-white/5 p-4 space-y-3"
                        >
                          <div className="flex flex-wrap justify-between gap-2">
                            <div>
                              <p className="font-semibold text-white">
                                {payment.paymentMethod}
                              </p>
                              <p className="text-xs text-gray-400">
                                {new Date(payment.date).toLocaleString('es-VE')}
                              </p>
                            </div>

                            <span className="text-sm font-semibold text-white">
                              {formatUSD(payment.amountAppliedUSD)}
                            </span>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                            <div>
                              <p className="text-xs text-gray-400">
                                Importe recibido
                              </p>
                              <p className="text-white">
                                {payment.currency === 'VES'
                                  ? formatVES(payment.amountReceived)
                                  : formatUSD(payment.amountReceived)}
                              </p>
                            </div>

                            <div>
                              <p className="text-xs text-gray-400">
                                Aplicado a la deuda
                              </p>
                              <p className="text-white">
                                {formatUSD(payment.amountAppliedUSD)}
                              </p>
                            </div>

                            <div>
                              <p className="text-xs text-gray-400">
                                Comisión generada
                              </p>
                              <p className="font-semibold text-emerald-400">
                                {payment.commission
                                  ? formatUSD(payment.commission.amountUSD)
                                  : 'No registrada'}
                              </p>
                            </div>

                            <div>
                              <p className="text-xs text-gray-400">
                                Comisión equivalente en VES
                              </p>
                              <p className="font-semibold text-white">
                                {commissionVES !== null
                                  ? formatVES(commissionVES)
                                  : 'No disponible'}
                              </p>
                            </div>

                            <div>
                              <p className="text-xs text-gray-400">
                                Tasa histórica para comisión
                              </p>
                              <p className="text-white">
                                {historicalRate !== null
                                  ? `${historicalRate} Bs/USD`
                                  : 'No disponible'}
                              </p>
                            </div>

                            {requiresReference && (
                              <div>
                                <p className="text-xs text-gray-400">
                                  Referencia bancaria
                                </p>
                                <p className="font-mono text-white break-all">
                                  {payment.paymentReference || 'No registrada'}
                                </p>
                              </div>
                            )}
                          </div>

                          {payment.commission && (
                            <p className="border-t border-white/10 pt-2 text-xs text-gray-400">
                              Comisión de {payment.commission.employeeName}:
                              {' '}
                              {payment.commission.percentage}%
                            </p>
                          )}
                        </article>
                      );
                    })}
                  </div>

                  <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-4 space-y-3">
                    <div className="flex justify-between gap-3">
                      <span className="text-sm text-gray-300">
                        Comisión total USD
                      </span>
                      <span className="font-bold text-emerald-400">
                        {formatUSD(totalCommissionUSD.toFixed(2, Big.roundHalfUp))}
                      </span>
                    </div>

                    <div className="flex justify-between gap-3">
                      <span className="text-sm text-gray-300">
                        Comisión total VES
                      </span>
                      <span className="font-bold text-white text-right">
                        {totalCommissionVES !== null
                          ? formatVES(
                            totalCommissionVES.toFixed(2, Big.roundHalfUp),
                          )
                          : 'No disponible: faltan tasas históricas'}
                      </span>
                    </div>
                  </div>
                </>
              )}
            <div className="history-print-actions flex justify-end gap-2 border-t border-white/10 pt-4">
              <button
                type="button"
                onClick={handlePrintCommissionHistory}
                disabled={
                  paymentHistoryQuery.isLoading ||
                  paymentHistoryQuery.isError
                }
                className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Printer size={16} />
                Imprimir historial
              </button>

              <button
                type="button"
                onClick={() => setHistorySale(null)}
                className="rounded-lg bg-white/10 px-4 py-2 text-sm font-medium text-white hover:bg-white/15"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
