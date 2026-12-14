import { RouteLoading } from '@/shell/RouteLoading';

/** Shown the moment a navigation here starts: this route's title, then the loader. */
export default function Loading() {
  return <RouteLoading label="studio.products" />;
}
