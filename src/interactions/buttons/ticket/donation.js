import createDonationHandler, {
  closeDonationHandler,
  claimDonationHandler,
  priorityDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
} from '../../../handlers/donationButtons.js';

export default [
  createDonationHandler,
  closeDonationHandler,
  claimDonationHandler,
  priorityDonationHandler,
  pinDonationHandler,
  unclaimDonationHandler,
  reopenDonationHandler,
  deleteDonationHandler,
];
