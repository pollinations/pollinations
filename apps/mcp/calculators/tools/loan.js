import { z } from "zod";

function fixedPayment(principal, rate, periods) {
    if (rate === 0) return principal / periods;
    const logGrowth = periods * Math.log1p(rate);
    // expm1 keeps the denominator accurate when the rate is tiny; 1 - exp(x)
    // cancels to 0 and can make the payment infinite instead of ~principal/periods.
    return (principal * rate) / -Math.expm1(-logGrowth);
}

// Round to cents after normalizing the binary approximation: 1.005 * 100 is
// stored as 100.49999999999999, which Math.round would take down to 1.00.
const roundCents = (value) =>
    Math.round(Number((value * 100).toPrecision(15))) / 100;

export const loanTools = [
    [
        "loan_payment",
        "Calculate the fixed payment for an amortized loan, with total paid and total interest. Local arithmetic; no network.",
        {
            principal: z
                .number()
                .positive()
                .max(1e12)
                .describe("Amount borrowed"),
            annual_rate_percent: z
                .number()
                .min(0)
                .max(1000)
                .describe("Nominal annual interest rate, in percent"),
            years: z
                .number()
                .positive()
                .max(100)
                .describe("Loan term in years"),
            payments_per_year: z
                .number()
                .int()
                .min(1)
                .max(52)
                .default(12)
                .describe("Payments per year, such as 12 for monthly"),
        },
        ({ principal, annual_rate_percent, years, payments_per_year }) => {
            const requestedPeriods = years * payments_per_year;
            const periods = Math.round(requestedPeriods);
            // JSON numbers are binary, so 8.2 × 15 is 122.99999999999999 even
            // though the requested product is exactly 123. Accept a few ulps,
            // but still reject a genuinely fractional number of payments.
            if (
                periods < 1 ||
                Math.abs(requestedPeriods - periods) >
                    Number.EPSILON * Math.max(1, Math.abs(requestedPeriods)) * 16
            ) {
                throw new Error(
                    "years × payments_per_year must be a whole number of payments",
                );
            }
            const payment = fixedPayment(
                principal,
                annual_rate_percent / 100 / payments_per_year,
                periods,
            );
            const totalPaid = payment * periods;
            return {
                payment: roundCents(payment),
                total_paid: roundCents(totalPaid),
                total_interest: roundCents(totalPaid - principal),
                periods,
                payments_per_year,
                annual_rate_percent,
            };
        },
    ],
];
