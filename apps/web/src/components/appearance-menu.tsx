import { LayoutPanelLeftIcon, MonitorIcon, MoonIcon, SunIcon, SunMoonIcon } from "lucide-react";

import {
  DropdownMenuCheck,
  DropdownMenuItem,
  DropdownMenuMeta,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { useAppearance } from "@opengeni/react/app/lib/appearance";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";

const options = [
  { value: "light", label: "Light", icon: SunIcon },
  { value: "dark", label: "Dark", icon: MoonIcon },
  { value: "system", label: "System", icon: MonitorIcon },
] as const;

/**
 * The account menu's Appearance row: it shows the current choice and opens a
 * Light / Dark / System list with the chosen option checked on the right.
 */
export function AppearanceSubmenu() {
  const { appearance, setAppearance } = useAppearance();
  const current = options.find((option) => option.value === appearance);

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <SunMoonIcon />
        Appearance
        <DropdownMenuMeta>{current?.label}</DropdownMenuMeta>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-40">
        {options.map(({ value, label, icon: Icon }) => (
          <DropdownMenuItem key={value} onSelect={() => setAppearance(value)}>
            <Icon />
            {label}
            <DropdownMenuCheck checked={appearance === value} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The account menu's "Simplified interface" switch, shown to everyone: on
 * shows the Geni name and its shorter navigation, off (the default) shows
 * everything as in Opengeni.
 */
export function SimplifiedInterfaceMenuItem() {
  const { simplified, setSimplified } = useSimplifiedInterface();

  return (
    <DropdownMenuItem
      onSelect={(event) => {
        // Keep the menu open so the check mark shows the change.
        event.preventDefault();
        setSimplified(!simplified);
      }}
    >
      <LayoutPanelLeftIcon />
      Simplified interface
      <DropdownMenuCheck checked={simplified} />
    </DropdownMenuItem>
  );
}
