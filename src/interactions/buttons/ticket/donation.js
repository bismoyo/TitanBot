import createDonationHandler, {
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
} from '../../../handlers/donationButtons.js';

export default [
  createDonationHandler,
  closeDonationHandler,
  claimDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
];
