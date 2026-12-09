import express from 'express';
import {
  createEmployee,
  getEmployees,
  updateEmployeePermissions,
  deleteEmployee,
  updateEmployeeCommission,
} from '../controllers/staff.controller.js';
import { requirePermission, requireRole } from '../middleware/requirePermission.js';
import { validate } from '../middleware/validate.js';
import { ROLES } from '../models/User.js';
import { updateEmployeeCommissionSchema } from '../validations/staff.validation.js';

const router = express.Router();

// ─── PROTECCIÓN DE RUTAS DE STAFF ──────────────────────────────────

router.get('/', requirePermission('staff_management'), getEmployees);
router.post('/', requirePermission('staff_management'), createEmployee);
router.put('/:id', requirePermission('staff_management'), updateEmployeePermissions);
router.delete('/:id', requirePermission('staff_management'), deleteEmployee);

// Solo el propietario del negocio puede modificar la comisión de un empleado.
router.patch(
  '/:id/commission',
  requireRole([ROLES.TENANT_OWNER]),
  validate(updateEmployeeCommissionSchema),
  updateEmployeeCommission
);

export default router;
