import { offerMovedMetadata, offerMovedPage } from '@/lib/offer-moved';

// The launch offer is over: this address sends the reader to pricing.
export const metadata = offerMovedMetadata('he');
export default offerMovedPage('he');
