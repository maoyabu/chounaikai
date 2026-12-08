import express from 'express';
import { currentFeeYear } from '../services/feeCheckoutService.js';
import { feeFooterLinks, feeGuidePath, feeLegalPath, loadPublicFeePage } from '../services/feeDisclosureService.js';

// 町内会費の公開ページ（ログイン不要）。feePaymentsRouter（ログイン必須）より前にマウントする。設計: docs/STRIPE_PAYMENTS.md
export const feePublicRouter = express.Router();

const render = (view, titleOf) => async (req, res, next) => {
  try {
    const page = await loadPublicFeePage({ associationId: req.params.associationId, fiscalYear: currentFeeYear() });
    res.set('Cache-Control', 'no-cache');
    return res.render(view, {
      title: titleOf(page), ...page,
      guidePath: feeGuidePath(page.association._id), legalPath: feeLegalPath(page.association._id),
      footerLinks: feeFooterLinks({ _id: page.association._id, feeDisclosure: page.disclosure })
    });
  } catch (error) {
    if (error.expose && error.status) return res.status(error.status).render('error', { title: '町内会費のご案内', message: error.message });
    return next(error);
  }
};

feePublicRouter.get('/:associationId/fees/guide', render('fee-guide', page => `${page.association.name} 町内会費のご案内`));
feePublicRouter.get('/:associationId/fees/legal', render('fee-legal', page => `${page.association.name} 特定商取引法に基づく表記`));
