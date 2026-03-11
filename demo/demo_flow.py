"""
demo_flow.py — Metaflow DAG Viewer demo fixture
================================================

A fan-out flow that exercises all DAG viewer features:
  • Linear steps (start → preprocess)
  • Branch fan-out (preprocess → branch_analysis + branch_stats)
  • Join step (branch_analysis + branch_stats → join)
  • Foreach fan-out (join → validate with foreach)
  • End step
  • @retry, @card decorators to test badge rendering
  • Three Parameters to test the parameter bar
"""

from metaflow import FlowSpec, step, retry, card, Parameter


class DemoFlow(FlowSpec):

    num_samples = Parameter(
        "num_samples",
        default=1000,
        type=int,
        help="Number of samples to generate for the demo dataset",
    )

    model_type = Parameter(
        "model_type",
        default="linear",
        type=str,
        help="Type of model to train: linear | tree | neural",
    )

    debug_mode = Parameter(
        "debug_mode",
        default=False,
        type=bool,
        help="Enable verbose logging and smaller dataset for fast iteration",
    )

    @step
    def start(self):
        """Entry point — validate parameters and set up run context."""
        print(f"Starting DemoFlow: samples={self.num_samples}, model={self.model_type}")
        self.run_config = {
            "samples": self.num_samples,
            "model":   self.model_type,
            "debug":   self.debug_mode,
        }
        self.next(self.preprocess)

    @retry(times=2)
    @step
    def preprocess(self):
        """Load raw data and apply feature engineering."""
        import random
        random.seed(42)
        self.dataset = [random.gauss(0, 1) for _ in range(self.num_samples)]
        self.feature_names = ["x1", "x2", "x3"]
        # Fan out into two parallel analysis branches
        self.next(self.branch_analysis, self.branch_stats)

    @card
    @step
    def branch_analysis(self):
        """Run statistical hypothesis tests on the dataset."""
        self.mean_val   = sum(self.dataset) / len(self.dataset)
        self.is_normal  = abs(self.mean_val) < 0.1  # rough normality check
        self.next(self.join)

    @card
    @step
    def branch_stats(self):
        """Compute descriptive statistics (min / max / std)."""
        data = sorted(self.dataset)
        self.min_val = data[0]
        self.max_val = data[-1]
        mean = sum(data) / len(data)
        self.std_val = (sum((x - mean) ** 2 for x in data) / len(data)) ** 0.5
        self.next(self.join)

    @step
    def join(self, inputs):
        """Merge branch results and prepare validation splits."""
        self.mean_val = inputs.branch_analysis.mean_val
        self.std_val  = inputs.branch_stats.std_val
        # Create 3 validation splits to drive a foreach
        self.validation_splits = [0, 1, 2]
        self.next(self.validate, foreach="validation_splits")

    @retry(times=1)
    @step
    def validate(self):
        """Evaluate model quality on a single validation split."""
        split_idx    = self.input
        self.score   = 0.8 + split_idx * 0.02   # mock metric
        self.split   = split_idx
        self.next(self.end)

    @step
    def end(self):
        """Collect all validation scores and print summary."""
        print("DemoFlow finished successfully.")
        print(f"  mean={self.mean_val:.4f}  std={self.std_val:.4f}")


if __name__ == "__main__":
    DemoFlow()
