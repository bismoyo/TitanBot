import createDonationHandler, {
  donationTermsHandler,
  donationTermsAgreeHandler,
  openDonationFormHandler,
  donationConfirmOrderHandler,
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
} from '../../../handlers/donationButtons.js';

export default [
  createDonationHandler,
  donationTermsHandler,
  donationTermsAgreeHandler,
  openDonationFormHandler,
  donationConfirmOrderHandler,
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
];
