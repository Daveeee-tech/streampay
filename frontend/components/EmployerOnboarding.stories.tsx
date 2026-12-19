import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, fn, within } from "storybook/test";

import EmployerOnboarding from "./EmployerOnboarding";
import { evaluateEmployerOnboarding } from "@/lib/employer-onboarding";

/**
 * Employer empty-state onboarding (issue #903): empty, wrong-network,
 * dismissed, and completed states. Visibility comes from the same pure
 * evaluator the dashboard uses, so a story cannot drift from behaviour.
 */
const meta = {
  title: "Chrome/EmployerOnboarding",
  component: EmployerOnboarding,
  tags: ["autodocs"],
  parameters: { layout: "fullscreen" },
  args: {
    networkMismatch: false,
    onPreset: fn(),
    onDismiss: fn(),
  },
} satisfies Meta<typeof EmployerOnboarding>;

export default meta;
type Story = StoryObj<typeof meta>;

const base = {
  address: "GEMPLOYER",
  loading: false,
  loadError: false,
  outgoingCount: 0,
  incomingCount: 0,
  networkMismatch: false,
  dismissed: false,
  retired: false,
};

export const Empty: Story = {
  args: { evaluation: evaluateEmployerOnboarding(base) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      await canvas.findByRole("heading", { name: /first payroll stream/i })
    ).toBeVisible();
    await expect(canvas.getByRole("button", { name: /monthly salary/i })).toBeVisible();
    await expect(canvas.getByRole("link", { name: /how streams work/i })).toHaveAttribute(
      "href",
      "/docs"
    );
  },
};

export const WrongNetwork: Story = {
  args: {
    evaluation: evaluateEmployerOnboarding({ ...base, networkMismatch: true }),
    networkMismatch: true,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(/wrong network/i)).toBeVisible();
  },
};

export const Dismissed: Story = {
  args: { evaluation: evaluateEmployerOnboarding({ ...base, dismissed: true }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("heading", { name: /first payroll/i })).toBeNull();
  },
};

export const Completed: Story = {
  args: { evaluation: evaluateEmployerOnboarding({ ...base, outgoingCount: 1 }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("heading", { name: /first payroll/i })).toBeNull();
  },
};
