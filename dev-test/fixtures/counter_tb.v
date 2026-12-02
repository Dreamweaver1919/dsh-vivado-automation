// Testbench for the counter fixture: drives clk/rst_n/en and checks the
// count against an independently computed expected value. Prints the
// "总计/通过/失败" summary lines that vivado_stage_simulate recognizes.
`timescale 1ns / 1ps

module counter_tb;

    reg clk;
    reg rst_n;
    reg en;
    wire [3:0] q;

    counter #(.WIDTH(4)) dut (
        .clk(clk), .rst_n(rst_n), .en(en), .q(q)
    );

    integer expected, total, passed, failed;

    initial begin
        clk = 1'b0;
        forever #5 clk = ~clk;
    end

    initial begin
        total = 0; passed = 0; failed = 0; expected = 0;

        rst_n = 1'b0; en = 1'b0;
        #12 rst_n = 1'b1;          // out of reset
        @(negedge clk); en = 1'b1; // start counting

        repeat (20) begin
            @(negedge clk);
            if (en) expected = expected + 1;
            total = total + 1;
            if (q === expected[3:0]) begin
                passed = passed + 1;
                if (passed <= 6)
                    $display("  周期 %0d: q=%0d 期望 %0d  PASS", total, q, expected[3:0]);
            end else begin
                failed = failed + 1;
                $display("  周期 %0d: q=%0d 期望 %0d  FAIL", total, q, expected[3:0]);
            end
        end

        en = 1'b0;
        @(negedge clk);
        if (q === expected[3:0]) begin passed = passed + 1; total = total + 1; end
        else begin failed = failed + 1; total = total + 1; end

        $display("");
        $display("================================================================");
        $display(" 总计 %0d 组  |  通过 %0d  |  失败 %0d", total, passed, failed);
        $display("================================================================");
        if (failed == 0) $display(" 结果: 全部通过 —— counter 行为正确");
        else             $display(" 结果: 存在 %0d 处不一致", failed);
        $finish;
    end

endmodule
