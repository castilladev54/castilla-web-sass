import {
  useQuery,
  useMutation,
  useQueryClient,
  keepPreviousData,
} from '@tanstack/react-query';
import type { AxiosError } from 'axios';
import { api as API } from '../../api/axiosClient';
import { useAuthStore } from '../../store/authStore';
import { exchangeRateKeys } from './useExchangeRateQueries';
import { cashShiftKeys } from './useCashShiftQueries';
import toast from 'react-hot-toast';
import type {
  Sale,
  SaleId,
  PaymentMethod,
  ProductId,
} from '@inventory/shared';

// ─── Query Keys ──────────────────────────────────────────────────────────────

export const saleKeys = {
  all: (branchId: string | null) => ['sales', branchId] as const,
  lists: (branchId: string | null) => [...saleKeys.all(branchId), 'list'] as const,
  list: (branchId: string | null, filters: SaleQueryFilters) => [...saleKeys.lists(branchId), filters] as const,
  paymentHistory: (branchId: string | null, saleId: SaleId | null) =>
    [...saleKeys.all(branchId), 'payment-history', saleId] as const,
};

// ─── Tipos de Payload ─────────────────────────────────────────────────────────

export interface SaleItemPayload {
  product_id: ProductId;
  quantity: string;
  unit_price: string;
}

export interface CreateSalePayload {
  items: SaleItemPayload[];
  payment_method: PaymentMethod;
  customer_id?: string | null;
  exchange_rate?: string | null;
  status?: 'completed' | 'pending';
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface UpdateSalePayload {
  payment_method?: PaymentMethod;
  items?: SaleItemPayload[];
}

export type CustomerPaymentMethod =
  | 'Efectivo'
  | 'Divisas'
  | 'Tarjeta'
  | 'Pago Movil'
  | 'Transferencia'
  | 'Zelle'
  | 'BIOPAGO';

export interface RegisterCustomerPaymentPayload {
  saleId: SaleId;
  amountReceived: string;
  currency: 'USD' | 'VES';
  paymentMethod: CustomerPaymentMethod;
  exchangeRate?: string;
  exchangeRateType: 'COMERCIAL' | 'NO_APLICA';
  idempotencyKey: string;
}

export interface RegisterCustomerPaymentRecord {
  _id: string;
  sale_id: string;
  customer_id: string;
  business_owner_id: string;
  shift_id: string;
  received_by: string;
  amount_received: string;
  currency: 'USD' | 'VES';
  amount_applied_usd: string;
  exchange_rate: string | null;
  commission_exchange_rate?: string | null;
  payment_reference?: string | null;
  exchange_rate_type: 'BCV' | 'COMERCIAL' | 'NO_APLICA';
  payment_method: CustomerPaymentMethod;
  idempotency_key: string;
  date: string;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterCustomerPaymentResponse {
  success: boolean;
  message: string;
  payment: RegisterCustomerPaymentRecord;
  sale: Sale;
  remainingBalance: string;
  commission: {
    percentage: string;
    amountUSD: string;
  };
  isDuplicate: boolean;
}

export interface CustomerPaymentHistoryItem {
  id: string;
  date: string;
  amountReceived: string;
  currency: 'USD' | 'VES';
  amountAppliedUSD: string;
  exchangeRate: string | null;
  commissionExchangeRate: string | null;
  paymentReference: string | null;
  exchangeRateType: 'BCV' | 'COMERCIAL' | 'NO_APLICA';
  paymentMethod: CustomerPaymentMethod;
  commission: {
    employeeName: string;
    percentage: string;
    amountUSD: string;
  } | null;
}

export interface SaleQueryFilters {
  page: number;
  limit: number;
  seller?: string | null;
  dateFilter?: string;
  dateFrom?: string;
  dateTo?: string;
  paymentMethod?: string;
  status?: string;
  branchId?: string;
  global?: boolean;
  is_credit_sale?: boolean;
}

type SaleListItem = Sale & {
  paid_amount?: string;
  remaining_balance?: string;
  employee_name_snapshot?: string | null;
  commission_percentage_snapshot?: string | null;
};

interface SaleListResponse {
  sales: SaleListItem[];
  total: number;
  totalPages: number;
  currentPage: number;
  totalAmount?: number;
  completedAmount?: number;
  pendingAmount?: number;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

export function useSalesQuery(filters: SaleQueryFilters) {
  const activeBranchId = useAuthStore((s) => s.activeBranchId);
  const params = new URLSearchParams({
    page: String(filters.page),
    limit: String(filters.limit),
  });
  if (filters.seller) params.set('seller', filters.seller);
  if (filters.dateFilter && filters.dateFilter !== 'all') params.set('dateFilter', filters.dateFilter);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (filters.paymentMethod && filters.paymentMethod !== 'all') params.set('paymentMethod', filters.paymentMethod);
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  if (filters.branchId) params.set('branchId', filters.branchId);
  if (filters.is_credit_sale !== undefined) {
    params.set("is_credit_sale", String(filters.is_credit_sale));
  }

  return useQuery<SaleListResponse>({
    queryKey: saleKeys.list(activeBranchId, filters),
    queryFn: async ({ signal }) => {
      const headers: Record<string, string> = {};
      if (filters.global) headers['x-global-request'] = 'true';

      const res = await API.get(`/sales?${params.toString()}`, { signal, headers });
      const data = res.data;
      return {
        sales: data.sales ?? data.data ?? (Array.isArray(data) ? data : []),
        total: data.total ?? 0,
        totalPages: data.totalPages ?? 1,
        currentPage: data.currentPage ?? filters.page,
        totalAmount: data.totalAmount ?? 0,
        completedAmount: data.completedAmount ?? data.totalAmount ?? 0,
        pendingAmount: data.pendingAmount ?? 0,
      };
    },
    placeholderData: keepPreviousData,
    staleTime: 2 * 60_000, // 2 minutos — alineado con TTL de Redis del backend
  });
}

// ─── Mutations ────────────────────────────────────────────────────────────────

export function useCreateSale() {
  const qc = useQueryClient();
  const activeBranchId = useAuthStore((s) => s.activeBranchId);
  return useMutation<Sale, Error, CreateSalePayload>({
    mutationFn: async ({ signal, idempotencyKey, ...payload }) => {
      const headers: Record<string, string> = {};
      if (idempotencyKey) {
        headers['x-idempotency-key'] = idempotencyKey;
      }
      if (activeBranchId) {
        headers['x-branch-id'] = activeBranchId;
      }

      // Sanitize payload: ensure quantity and unit_price are strings
      const sanitizedPayload = {
        ...payload,
        items: payload.items.map((item) => ({
          ...item,
          quantity: String(item.quantity),
          unit_price: String(item.unit_price),
        })),
      };

      const res = await API.post('/sales', sanitizedPayload, {
        signal,
        headers,
      });
      return (res.data.sale ?? res.data) as Sale;
    },

    onSuccess: () => {
      // Una venta descuenta stock → invalida productos + ventas + analytics
      qc.invalidateQueries({ queryKey: saleKeys.all(activeBranchId) });
      qc.invalidateQueries({ queryKey: ['products', activeBranchId] });
    },
    onError: (err: Error) => {
      const error = err as AxiosError<{ message?: string; error?: string }>;
      if (error?.response?.status === 403) {
        const userId = useAuthStore.getState().user?._id;
        qc.invalidateQueries({ queryKey: cashShiftKeys.current(activeBranchId, userId ?? null) });
        toast.error("Turno de caja cerrado o expirado. Abre un nuevo turno.");
      }

      // Recuperación automática JIT: Si la tasa de cambio cambió, invalidamos la tasa para forzar un refetch.
      if (error?.response?.status === 409 && error?.response?.data?.error === 'EXCHANGE_RATE_MISMATCH') {
        qc.invalidateQueries({ queryKey: exchangeRateKeys.all });
      }
    },
  });
}

/** Cancelar una venta — el backend devuelve el stock y marca is_cancelled: true */
export function useCancelSale() {
  const qc = useQueryClient();
  return useMutation<Sale, Error, SaleId>({
    mutationFn: async (id) => {
      const res = await API.put(`/sales/${id}/cancel`); // Nota: El store legacy usa PUT /sales/:id/cancel
      return (res.data.sale ?? res.data) as Sale;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['products'] }); // stock regresa al inventario
    },
  });
}

/** Actualizar una venta (Editar venta) */
export function useUpdateSale() {
  const qc = useQueryClient();
  return useMutation<Sale, Error, { id: SaleId; data: UpdateSalePayload }>({
    mutationFn: async ({ id, data }) => {
      const res = await API.patch(`/sales/${id}`, data);
      return (res.data.sale ?? res.data) as Sale;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sales'] });
      qc.invalidateQueries({ queryKey: ['products'] });
    },
  });
}

export function useCustomerPaymentHistory(saleId: SaleId | null) {
  const activeBranchId = useAuthStore((s) => s.activeBranchId);

  return useQuery<CustomerPaymentHistoryItem[]>({
    queryKey: saleKeys.paymentHistory(activeBranchId, saleId),

    queryFn: async ({ signal }) => {
      if (!saleId) {
        throw new Error('No se proporcionó el ID de la venta.');
      }

      const res = await API.get(`/sales/${saleId}/payments`, {
        signal,
      });

      return res.data.payments as CustomerPaymentHistoryItem[];
    },

    enabled: Boolean(saleId),
    staleTime: 30_000,
  });
}

export function useRegisterCustomerPayment() {
  const qc = useQueryClient();
  const activeBranchId = useAuthStore((s) => s.activeBranchId);

  return useMutation<
    RegisterCustomerPaymentResponse,
    Error,
    RegisterCustomerPaymentPayload
  >({
    mutationFn: async ({
      saleId,
      idempotencyKey,
      ...payload
    }) => {
      if (!activeBranchId) {
        throw new Error('No hay una sucursal activa seleccionada.');
      }

      const res = await API.post(
        `/sales/${saleId}/payments`,
        payload,
        {
          headers: {
            'x-branch-id': activeBranchId,
            'x-idempotency-key': idempotencyKey,
          },
        },
      );

      return res.data as RegisterCustomerPaymentResponse;
    },
    onSuccess: () => {
      qc.invalidateQueries({
        queryKey: saleKeys.all(activeBranchId),
      });
    },
  });
}
