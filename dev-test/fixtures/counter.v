// Self-checking test fixture: 4-bit counter with synchronous enable.
`timescale 1ns / 1ps

module counter #(
    parameter WIDTH = 4
)(
    input  wire             clk,
    input  wire             rst_n,
    input  wire             en,
    output reg  [WIDTH-1:0] q
);

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            q <= {WIDTH{1'b0}};
        end else if (en) begin
            q <= q + 1'b1;
        end
    end

endmodule
