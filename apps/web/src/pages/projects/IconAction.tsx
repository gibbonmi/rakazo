import { Button } from "@rakazo/ui-web";
import type { LucideIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { IconTooltip } from "../../components/IconTooltip";

/** A control known by its symbol: its name stays as the accessible name and the tooltip. */
export function IconAction({
  icon: Icon,
  name,
  variant = "ghost",
  size = "icon",
  ...props
}: Omit<ComponentProps<typeof Button>, "children" | "aria-label"> & {
  icon: LucideIcon;
  name: string;
}) {
  return (
    <IconTooltip label={name}>
      <Button type="button" variant={variant} size={size} aria-label={name} {...props}>
        <Icon aria-hidden />
      </Button>
    </IconTooltip>
  );
}
