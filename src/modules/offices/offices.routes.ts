import { Router } from 'express';
import { asyncHandler } from '../../middleware/asyncHandler';
import { requireRole } from '../../middleware/auth';
import { idParam, validate } from '../../middleware/validate';
import * as controller from './offices.controller';
import { createOfficeBody, listOfficesQuery, updateCompanyBody, updateOfficeBody } from './offices.schemas';

const superAdmin = requireRole('SUPER_ADMIN');

/**
 * Mounted at /admin/offices. Admins list and read the offices they manage; only the super admin creates, edits,
 * retires or restores offices.
 */
export const adminOfficesRouter = Router();

adminOfficesRouter.get('/', validate({ query: listOfficesQuery }), asyncHandler(controller.list));
adminOfficesRouter.post(
  '/',
  superAdmin,
  validate({ body: createOfficeBody }),
  asyncHandler(controller.create),
);
adminOfficesRouter.get('/:id', validate({ params: idParam }), asyncHandler(controller.get));
adminOfficesRouter.patch(
  '/:id',
  superAdmin,
  validate({ params: idParam, body: updateOfficeBody }),
  asyncHandler(controller.update),
);
adminOfficesRouter.post(
  '/:id/deactivate',
  superAdmin,
  validate({ params: idParam }),
  asyncHandler(controller.deactivate),
);
adminOfficesRouter.post(
  '/:id/reactivate',
  superAdmin,
  validate({ params: idParam }),
  asyncHandler(controller.reactivate),
);

/** Mounted at /admin/office: the caller's home office (kept for older apps). */
export const adminOfficeRouter = Router();

adminOfficeRouter.get('/', asyncHandler(controller.getOwn));
adminOfficeRouter.patch(
  '/',
  superAdmin,
  validate({ body: updateOfficeBody }),
  asyncHandler(controller.updateOwn),
);

/** Mounted at /admin/company: company-wide settings (the timezone). Super admin changes them. */
export const adminCompanyRouter = Router();

adminCompanyRouter.get('/', asyncHandler(controller.getCompany));
adminCompanyRouter.patch(
  '/',
  superAdmin,
  validate({ body: updateCompanyBody }),
  asyncHandler(controller.updateCompany),
);

/** Mounted at /offices: public list of active office names for the sign-up form. */
export const publicOfficesRouter = Router();

publicOfficesRouter.get('/', asyncHandler(controller.names));
