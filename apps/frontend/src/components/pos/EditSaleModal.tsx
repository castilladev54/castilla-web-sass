import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Save } from "lucide-react";
import Button from "../atoms/Button";
import { useUpdateSale } from "../../hooks/queries/useSaleQueries";
import {
  PAYMENT_METHODS,
  type SaleDetailDTO,
  type PaymentMethod,
  type ProductId,
} from "@inventory/shared";
import type { FormEvent } from "react";
import toast from "react-hot-toast";

interface EditSaleModalProps {
  isOpen: boolean;
  onClose: () => void;
  sale: SaleDetailDTO;
  onSave: () => void;
}

interface EditableSaleItem {
  product_id: ProductId | null;
  name: string;
  quantity: number | string;
  unit_price: number;
  unit_type: string;
}

const EditSaleModal = ({ isOpen, onClose, sale, onSave }: EditSaleModalProps) => {
  const updateSaleMutation = useUpdateSale();

  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    () => sale.payment_method || "Efectivo"
  );

  const [items, setItems] = useState<EditableSaleItem[]>(() =>
    sale.items.map((i) => ({
      product_id: i.product_id?._id ?? null,
      name: i.product_id?.name ?? "Producto desconocido",
      quantity: Number(i.quantity) || 0,
      unit_price: Number(i.unit_price) || 0,
      unit_type: i.product_id?.unit_type ?? "unidad",
    }))
  );

  const computedTotal = items.reduce(
    (sum, item) => sum + Number(item.quantity) * Number(item.unit_price),
    0
  );

  const handleQtyChange = (idx: number, newQty: string) => {
    if (newQty !== "") {
      const value = Number(newQty);

      if (!Number.isFinite(value) || value < 0) return;
    }

    setItems((prev) =>
      prev.map((item, index) =>
        index === idx ? { ...item, quantity: newQty } : item
      )
    );
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();

    for (const item of items) {
      const quantity = Number(item.quantity);

      if (!Number.isFinite(quantity) || quantity <= 0) {
        toast.error(`La cantidad de ${item.name} debe ser mayor que cero.`);
        return;
      }

      if (
        item.unit_type === "unidad" &&
        !Number.isInteger(quantity)
      ) {
        toast.error(`${item.name} se vende por unidades y no acepta decimales.`);
        return;
      }
    }

    const itemsWithoutProduct = items.some((item) => !item.product_id);
    if (itemsWithoutProduct) {
      toast.error("No se puede actualizar: hay productos sin identificador válido.");
      return;
    }

    const validItems = items.filter(
      (item): item is EditableSaleItem & { product_id: ProductId } =>
        item.product_id !== null
    );
    const payload = {
      payment_method: paymentMethod,
      items: validItems.map((item) => ({
        product_id: item.product_id,
        quantity: String(Number(item.quantity) || 0),
        unit_price: String(Number(item.unit_price) || 0),
      })),
    };

    updateSaleMutation.mutate(
      { id: sale._id, data: payload },
      {
        onSuccess: () => {
          onSave();
        },
        onError: (err: any) => {
          toast.error(err?.response?.data?.message || "Error al actualizar la venta");
        },
      }
    );
  };

  if (!isOpen || !sale) return null;

  return (
    <AnimatePresence>
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 overflow-y-auto">
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: 10 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: 10 }}
          className="bg-[#1a1a24] border border-white/10 rounded-2xl w-full max-w-lg my-8 overflow-hidden shadow-2xl flex flex-col max-h-[90vh]"
        >
          <div className="flex justify-between items-center p-5 border-b border-white/5 shrink-0">
            <h3 className="text-xl font-bold text-white">Editar Venta</h3>
            <button
              type="button"
              onClick={onClose}
              className="text-gray-400 hover:text-white transition"
              disabled={updateSaleMutation.isPending}
            >
              <X size={20} />
            </button>
          </div>

          <div className="p-6 overflow-y-auto flex-1">
            <form id="edit-sale-form" onSubmit={handleSubmit} className="flex flex-col gap-6">
              <div>
                <label htmlFor="edit-payment" className="block text-sm font-medium text-gray-300 mb-1">
                  Método de Pago
                </label>
                <select
                  id="edit-payment"
                  value={paymentMethod}
                  onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                  disabled={updateSaleMutation.isPending}
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-white focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition outline-none"
                >
                  {PAYMENT_METHODS.map((pm) => (
                    <option key={pm} value={pm}>
                      {pm === "Pago Movil" ? "Pago Móvil" : pm}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <h4 className="text-sm font-medium text-gray-300 mb-2">Artículos (Editar Cantidad)</h4>
                <div className="bg-black/30 border border-white/5 rounded-xl overflow-hidden divide-y divide-white/5">
                  {items.map((item, idx) => {
                    const isFractional = item.unit_type !== "unidad";
                    return (
                      <div key={idx} className="p-3 flex items-center justify-between gap-4">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm text-white font-medium truncate">{item.name}</p>
                          <p className="text-xs text-gray-400">
                            ${Number(item.unit_price).toFixed(2)} / {item.unit_type}
                          </p>
                        </div>
                        <div className="w-24 shrink-0">
                          <input
                            type="number"
                            min="0"
                            step={isFractional ? "0.001" : "1"}
                            value={item.quantity}
                            onChange={(e) => handleQtyChange(idx, e.target.value)}
                            disabled={updateSaleMutation.isPending}
                            className="w-full bg-black/50 border border-white/10 rounded-lg px-2 py-1.5 text-center text-white focus:border-orange-500 focus:ring-1 focus:ring-orange-500 transition outline-none text-sm"
                          />
                        </div>
                        <div className="w-20 text-right shrink-0">
                          <p className="text-sm text-amber-500 font-medium">
                            ${(Number(item.quantity) * Number(item.unit_price)).toFixed(2)}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-between items-center bg-orange-500/10 border border-orange-500/20 rounded-xl p-4">
                <span className="text-orange-400 font-medium">Total Calculado</span>
                <span className="text-2xl font-bold text-amber-500">${computedTotal.toFixed(2)}</span>
              </div>
            </form>
          </div>

          <div className="p-5 border-t border-white/5 bg-black/20 shrink-0">
            <div className="flex gap-3">
              <Button
                type="button"
                variant="ghost"
                onClick={onClose}
                className="flex-1 text-gray-400 hover:text-white"
                disabled={updateSaleMutation.isPending}
              >
                Cancelar
              </Button>
              <Button
                type="submit"
                form="edit-sale-form"
                variant="primary"
                className="flex-1 justify-center"
                disabled={updateSaleMutation.isPending}
              >
                {updateSaleMutation.isPending ? (
                  "Guardando..."
                ) : (
                  <>
                    <Save size={18} className="mr-2" /> Guardar Cambios
                  </>
                )}
              </Button>
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>
  );
};

export default EditSaleModal;

